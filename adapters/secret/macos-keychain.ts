import { spawnSync } from "node:child_process";
import { userInfo } from "node:os";

export type LocalKeychainAction = "add" | "rotate" | "remove";
export interface LocalKeychainEntry {
  readonly account: string;
  readonly label: string;
}
export type LocalKeychainResult = "done" | "unsupported" | "interactive_required" | "not_confirmed";
export interface LocalKeychain {
  platformSupported: boolean;
  interactive: boolean;
  apply(action: LocalKeychainAction, entry: LocalKeychainEntry): LocalKeychainResult;
}

const SECURITY = "/usr/bin/security";
const SERVICE = "com.jionpz.jspace.local-credential";

function systemKeychain(argv: readonly string[]): boolean {
  const user = userInfo();
  // The system handles interactive secret entry. No value enters argv, JS, or
  // an inherited environment. Never pass -A, -p, or a value after the final -w.
  const child = spawnSync(SECURITY, argv, {
    env: { PATH: "/usr/bin:/bin", HOME: user.homedir, LOGNAME: user.username, USER: user.username, LANG: "C" },
    shell: false,
    stdio: ["inherit", "ignore", "inherit"],
  });
  return child.status === 0 && child.error === undefined;
}

export function macosKeychain(
  platform: string = process.platform,
  interactive = process.stdin.isTTY === true && process.stderr.isTTY === true,
  invoke: (argv: readonly string[]) => boolean = systemKeychain,
): LocalKeychain {
  const platformSupported = platform === "darwin";
  return {
    platformSupported,
    interactive,
    apply(action, entry) {
      if (!platformSupported) return "unsupported";
      if (!interactive) return "interactive_required";
      if (!/^[a-f0-9]{64}$/.test(entry.account) || !/^JSpace: [a-z0-9-]{1,64}\/[a-z0-9-]{1,64}$/.test(entry.label)) return "not_confirmed";
      const selector = ["-s", SERVICE, "-a", entry.account];
      const argv = action === "remove"
        ? ["delete-generic-password", ...selector]
        : ["add-generic-password", ...selector, "-l", entry.label, "-T", "",
          ...(action === "rotate" ? ["-U"] : []), "-w"];
      try { return invoke(argv) ? "done" : "not_confirmed"; }
      catch { return "not_confirmed"; }
    },
  };
}
