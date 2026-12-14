"""Opt-in POSIX launcher and SessionStart handler. Install outside repositories; run with python3 -I."""
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import signal
import stat
import subprocess
import sys
import time

BASE = Path(__file__).resolve().parent
TOKEN = "JSPACE_PROJECT_START_ONCE"


def unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate JSON key")
    return result


def private(path, directory=False):
    meta = path.lstat()
    right_type = stat.S_ISDIR if directory else stat.S_ISREG
    if not right_type(meta.st_mode) or meta.st_uid != os.getuid() or meta.st_mode & 0o077:
        raise ValueError("expected a private user-owned directory or file")
    return meta


def config(host):
    private(BASE, directory=True)
    private(BASE / "hosts.json")
    raw = (BASE / "hosts.json").read_bytes()
    settings = json.loads(raw, object_pairs_hook=unique)
    entry = settings[host]
    paths = [entry["bin"], settings["jspace"], settings["workbench"], settings["gbrain"]]
    if not all(isinstance(p, str) and os.path.isabs(p) for p in paths):
        raise ValueError("expected absolute paths")
    ids = entry["projects"]
    if not isinstance(ids, list) or not 1 <= len(ids) <= 100 or not all(
            re.fullmatch("[a-z0-9][a-z0-9-]*", item) for item in ids):
        raise ValueError("expected explicit project IDs")
    return raw, paths, ",".join(ids)


def ticket(host, raw, token):
    # Only an empty directory with an opaque name. No session, cwd or context on disk.
    key = json.dumps([host, os.getcwd(), token]).encode() + raw
    return BASE / (".once-" + hashlib.sha256(key).hexdigest())


def launch(host):
    if not all(os.isatty(fd) for fd in (0, 1, 2)):
        return 2
    raw, paths, _ = config(host)
    token = secrets.token_hex(32)
    once = ticket(host, raw, token)
    once.mkdir(mode=0o700)
    try:
        # Never forward arguments, prompt text, profiles or a caller-controlled command.
        argv = [paths[0]] + (["--no-daemon"] if host == "codex" else [])
        return subprocess.run(argv, env={**os.environ, TOKEN: token}).returncode
    finally:
        try:
            once.rmdir()
        except FileNotFoundError:
            pass  # claimed


def timed_out(*_):
    raise TimeoutError()


def hook(host):
    token = os.environ.get(TOKEN, "")
    if not re.fullmatch("[0-9a-f]{64}", token):
        return
    raw, (_, binary, root, gbrain), ids = config(host)
    once = ticket(host, raw, token)
    if not 0 <= time.time() - private(once, directory=True).st_mtime <= 15:
        return
    once.rmdir()  # Atomic, consumed even on malformed input, skipped scope or CLI failure.
    if sys.stdin.isatty():
        return
    signal.signal(signal.SIGALRM, timed_out)
    signal.setitimer(signal.ITIMER_REAL, 0.5)
    try:
        body = sys.stdin.buffer.read(65537)
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
    if len(body) > 65536:
        return
    event = json.loads(body, object_pairs_hook=unique)
    if (event.get("hook_event_name") != "SessionStart" or event.get("source") != "startup"
            or not isinstance(event.get("session_id"), str) or not event["session_id"].strip()
            or event.get("cwd") != os.getcwd() or "agent_id" in event or "agent_type" in event):
        return
    env = dict(os.environ, GBRAIN_BIN=gbrain)
    env.pop(TOKEN)
    result = subprocess.run(
        [binary, "context", "project-start", "--dir", root, "--projects", ids,
         "--harness", host, "--interactive"],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        timeout=5, env=env)
    if result.returncode or not result.stdout or len(result.stdout) > 65536:
        return
    out = json.loads(result.stdout, object_pairs_hook=unique)
    text = out["hookSpecificOutput"]["additionalContext"]
    # Never forward prompt/permission overrides, diagnostics or other host controls.
    if isinstance(text, str) and text.strip() and len(text.encode()) <= 2048 and out == {"hookSpecificOutput": {
            "hookEventName": "SessionStart", "additionalContext": text}}:
        print(json.dumps(out))


def main():
    if len(sys.argv) != 3 or sys.argv[1] not in ("launch", "hook") or sys.argv[2] not in ("claude", "codex"):
        return 2
    action, host = sys.argv[1:]
    if (not sys.flags.isolated or os.name != "posix"
            or os.environ.get("JSPACE_HOOKS") == "0" or os.environ.get("JSPACE_DISABLE_HOOKS") == "1"
            or any(os.environ.get(key, "").lower() in ("1", "true", "on", "yes")
                   for key in ("CI", "CLAUDE_NON_INTERACTIVE", "CODEX_NON_INTERACTIVE"))):
        return 0 if action == "hook" else 2
    try:
        if action == "hook":
            hook(host)
            return 0
        return launch(host)
    except (OSError, KeyError, ValueError, TypeError, AttributeError, RecursionError, subprocess.TimeoutExpired):
        if action == "hook":
            return 0
        print("Check the private launcher setup or use the original CLI.", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
