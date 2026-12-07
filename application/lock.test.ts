// application/lock.test.ts — exclusive file lock: O_EXCL acquire,
// stale removal, and ownership-token release (never clobbers a newer holder).
// Run: bun test application/lock.test.ts
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CliError } from "../core/shared/errors.ts";
import { GBRAIN_TIMEOUT_MS } from "../adapters/gbrain/gbrain.ts";
import {
  acquireLock,
  MUTATION_LOCK_STALE_MS,
  mutationLockPath,
  PENDING_MUTATION_LOCK_STALE_MS,
  pendingMutationLockPath,
  withWorkbenchMutationLock,
  type LockFs,
} from "./lock.ts";

interface FakeFs extends LockFs {
  files: Record<string, string>;
  mtime: Record<string, number>;
  now0: number;
}

function fakeFs(initial: Record<string, string> = {}): FakeFs {
  const files: Record<string, string> = { ...initial };
  const mtime: Record<string, number> = {};
  const now0 = 1_000_000;
  let nextFd = 1;
  const fdToPath = new Map<number, string>();
  return {
    files,
    mtime,
    now0,
    openSync(p, _flags) {
      if (p in files) throw new Error("EEXIST");
      files[p] = "";
      const fd = nextFd++;
      fdToPath.set(fd, p);
      return fd;
    },
    writeSync(fd, content) {
      files[fdToPath.get(fd)!] = content;
    },
    closeSync(fd) {
      fdToPath.delete(fd);
    },
    readFileSync(p) {
      return files[p];
    },
    statSync(p) {
      return { mtimeMs: mtime[p] ?? now0 };
    },
    unlinkSync(p) {
      delete files[p];
    },
    existsSync(p) {
      return p in files;
    },
    now: () => now0,
  };
}

test("fresh lock held by another process -> null (skip), not removed", () => {
  const fs = fakeFs({ lock: "99999" });
  const lock = acquireLock("lock", "me", 1000, fs);
  expect(lock).toBeNull();
  expect(fs.files["lock"]).toBe("99999"); // untouched
});

test("stale lock is removed and re-acquired with our token", () => {
  const fs = fakeFs({ lock: "old-holder" });
  fs.mtime["lock"] = fs.now0 - 5000; // older than staleMs=1000
  const lock = acquireLock("lock", "me", 1000, fs);
  expect(lock?.held).toBe(true);
  expect(fs.files["lock"]).toBe("me");
});

test("acquire -> held; release removes only our token", () => {
  const fs = fakeFs();
  const lock = acquireLock("lock", "me", 1000, fs)!;
  expect(lock.held).toBe(true);
  lock.release();
  expect("lock" in fs.files).toBe(false);
});

test("release does not clobber a newer holder's lock (token mismatch)", () => {
  const fs = fakeFs();
  const lock = acquireLock("lock", "me", 1000, fs)!;
  // a later process replaced the lock after we finished our work
  fs.files["lock"] = "newer-holder";
  lock.release();
  expect(fs.files["lock"]).toBe("newer-holder"); // never deleted
});

test("release on a vanished lock is a no-op (no throw)", () => {
  const fs = fakeFs();
  const lock = acquireLock("lock", "me", 1000, fs)!;
  delete fs.files["lock"];
  expect(() => lock.release()).not.toThrow();
});

test("post-create write failure removes the poison lock and propagates (not EEXIST)", () => {
  // openSync("wx") succeeded (lock file is OURS) but the token write fails with
  // a real non-contention error (ENOSPC). This must NOT be treated as "another
  // holder" — the 0-byte poison lock is removed and the error is rethrown, so
  // every process is not blocked for staleMs (issue #8 #7).
  const fs = fakeFs();
  fs.writeSync = () => {
    const e = new Error("ENOSPC: no space left on device");
    (e as { code?: string }).code = "ENOSPC";
    throw e;
  };
  expect(() => acquireLock("lock", "me", 1000, fs)).toThrow(/ENOSPC/);
  expect(fs.files).toEqual({}); // poison lock cleaned up
  expect(fs.existsSync("lock")).toBe(false);
});


test("non-contention open error (EACCES) propagates, never becomes lock contention", () => {
  const fs = fakeFs();
  fs.openSync = () => {
    const e = new Error("EACCES: permission denied");
    (e as { code?: string }).code = "EACCES";
    throw e;
  };
  expect(() => acquireLock("lock", "me", 1000, fs)).toThrow(/EACCES/);
});

test("mutationLockPath uses .jspace/state/locks", () => {
  expect(mutationLockPath("/wb")).toBe(join("/wb", ".jspace", "state", "locks", "mutation.lock"));
});

test("workbench mutation lock fails fast when another holder is fresh", () => {
  const root = mkdtempSync(join(tmpdir(), "jspace-lock-"));
  try {
    const lockPath = mutationLockPath(root);
    const fs = fakeFs({ [lockPath]: "other-process" });
    fs.mtime[lockPath] = fs.now0;
    let ran = false;
    let thrown: unknown;
    try {
      withWorkbenchMutationLock(root, () => { ran = true; }, { fs, token: "me" });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(CliError);
    expect((thrown as Error).message).toContain("another jspace process is modifying this workbench");
    expect((thrown as Error).message).toContain(lockPath);
    expect(ran).toBe(false);
    expect(fs.files[lockPath]).toBe("other-process"); // fresh foreign lock untouched
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workbench mutation lock reclaims a stale lock and releases it after the callback", () => {
  const root = mkdtempSync(join(tmpdir(), "jspace-lock-"));
  try {
    const lockPath = mutationLockPath(root);
    const fs = fakeFs({ [lockPath]: "crashed-holder" });
    fs.mtime[lockPath] = fs.now0 - MUTATION_LOCK_STALE_MS - 1;
    let tokenWhileHeld = "";
    const result = withWorkbenchMutationLock(root, () => {
      tokenWhileHeld = fs.files[lockPath];
      return "ok";
    }, { fs, token: "me" });
    expect(result).toBe("ok");
    expect(tokenWhileHeld).toBe("me");
    expect(fs.existsSync(lockPath)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workbench mutation lock release never deletes a newer holder", () => {
  const root = mkdtempSync(join(tmpdir(), "jspace-lock-"));
  try {
    const lockPath = mutationLockPath(root);
    const fs = fakeFs();
    withWorkbenchMutationLock(root, () => {
      fs.files[lockPath] = "newer-holder"; // lock replaced after our critical section
    }, { fs, token: "me" });
    expect(fs.files[lockPath]).toBe("newer-holder");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("same-root reentry fails explicitly; different roots may be held together", () => {
  const rootA = mkdtempSync(join(tmpdir(), "jspace-lock-a-"));
  const rootB = mkdtempSync(join(tmpdir(), "jspace-lock-b-"));
  try {
    let differentRootRan = false;
    withWorkbenchMutationLock(rootA, () => {
      expect(() => withWorkbenchMutationLock(rootA, () => undefined)).toThrow(/nested workbench mutation lock/);
      withWorkbenchMutationLock(rootB, () => { differentRootRan = true; });
    });
    expect(differentRootRan).toBe(true);
    expect(existsSync(mutationLockPath(rootA))).toBe(false);
    expect(existsSync(mutationLockPath(rootB))).toBe(false);
  } finally {
    rmSync(rootA, { recursive: true, force: true });
    rmSync(rootB, { recursive: true, force: true });
  }
});

test("lost-update control: unlocked interleave drops one writer", () => {
  const root = mkdtempSync(join(tmpdir(), "jspace-lock-"));
  const stateFile = join(root, "state.json");
  try {
    writeFileSync(stateFile, JSON.stringify({ items: [] }));
    const first = JSON.parse(readFileSync(stateFile, "utf-8")) as { items: string[] };
    const second = JSON.parse(readFileSync(stateFile, "utf-8")) as { items: string[] };
    first.items.push("first");
    second.items.push("second");
    writeFileSync(stateFile, JSON.stringify(first));
    writeFileSync(stateFile, JSON.stringify(second));
    expect((JSON.parse(readFileSync(stateFile, "utf-8")) as { items: string[] }).items).toEqual(["second"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("locked read-modify-write sections serialize: both updates survive", () => {
  const root = mkdtempSync(join(tmpdir(), "jspace-lock-"));
  const stateFile = join(root, "state.json");
  try {
    writeFileSync(stateFile, JSON.stringify({ items: [] }));
    withWorkbenchMutationLock(root, () => {
      const state = JSON.parse(readFileSync(stateFile, "utf-8")) as { items: string[] };
      state.items.push("first");
      writeFileSync(stateFile, JSON.stringify(state));
    });
    withWorkbenchMutationLock(root, () => {
      const state = JSON.parse(readFileSync(stateFile, "utf-8")) as { items: string[] };
      state.items.push("second");
      writeFileSync(stateFile, JSON.stringify(state));
    });
    expect((JSON.parse(readFileSync(stateFile, "utf-8")) as { items: string[] }).items).toEqual(["first", "second"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- pending mutation lock stays workbench-owned ----

test("pendingMutationLockPath lives under the owning workbench", () => {
  expect(pendingMutationLockPath("/wb")).toBe(join("/wb", ".jspace", "state", "locks", "pending.lock"));
});

test("pending stale budget outlives one gbrain call", () => {
  // applyPending awaits gbrain inside the lock. If the stale budget were <= the
  // gbrain timeout, a slow-but-alive applier would be reclaimed mid-await and
  // two appliers could put the same envelope.
  expect(PENDING_MUTATION_LOCK_STALE_MS).toBeGreaterThan(GBRAIN_TIMEOUT_MS);
});

test("stale lock reclaim uses atomic rename and never clobbers a fresh winner lock", () => {
  const root = mkdtempSync(join(tmpdir(), "jspace-reclaim-"));
  try {
    const lockPath = mutationLockPath(root);
    mkdirSync(join(root, ".jspace", "state", "locks"), { recursive: true });
    // Simulate a dead PID holder (99999999 does not exist) even with fresh mtime.
    writeFileSync(lockPath, "99999999:11111111-1111-4111-8111-111111111111");
    let innerToken = "";
    withWorkbenchMutationLock(root, () => {
      innerToken = readFileSync(lockPath, "utf-8");
    }, { token: "winner-token" });
    expect(innerToken).toBe("winner-token");
    expect(existsSync(lockPath)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
