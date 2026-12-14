"""POSIX contract test with a synthetic TTY. No real harness, credentials, provider, or project."""
import json
import os
from pathlib import Path
import pty
import shlex
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve()
SCRIPT = HERE.with_name("project-start-native.py")
PYTHON = [sys.executable, "-I"]
GOOD = {"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": "阶段 A"}}


def fixture(command):
    base = Path.home()
    case = os.environ["CASE"]
    if command == "jspace":
        (base / "argv").write_text(json.dumps([sys.argv[2:], os.getcwd(), os.environ["GBRAIN_BIN"]]))
        print("private diagnostic", file=sys.stderr)
        if case == "empty":
            return
        if case == "bad":
            print("{error")
        elif case == "control":
            print(json.dumps({**GOOD, "continue": False}))
        else:
            print(json.dumps(GOOD))
        sys.exit(1 if case == "error" else 0)

    event = {"hook_event_name": "SessionStart", "session_id": "s1", "source": "startup", "cwd": os.getcwd()}
    if case in ("resume", "compact", "clear", "fork"):
        event["source"] = case
    if case == "wrong-cwd":
        event["cwd"] = str(base)
    if case == "subagent":
        event["agent_id"] = "other"
    if case == "disabled":
        os.environ["JSPACE_HOOKS"] = "0"
    if case == "expired":
        os.utime(next(base.glob(".once-*")), (0, 0))
    if case == "public":
        next(base.glob(".once-*")).chmod(0o755)
    if case == "spoofed":
        os.environ["JSPACE_PROJECT_START_ONCE"] = "a" * 64
    if case == "other-process-cwd":
        os.chdir(base)
        event["cwd"] = str(base)
    cmd = [*PYTHON, base / SCRIPT.name, "hook", command]
    payload = "{" if case == "malformed" else json.dumps(event)
    runs = []
    for _ in range(2 if case == "ok" else 1):
        with subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
            if case == "stalled":
                proc.wait(timeout=3)
            out, err = proc.communicate(input=payload.encode(), timeout=5)
            runs.append([proc.returncode, out.decode(), err.decode()])
    (base / "result").write_text(json.dumps([sys.argv[2:], runs]))


class NativeTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = base = Path(tmp.name).resolve()
        self.cwd = base / "repo $; 测试"
        self.cwd.mkdir()
        self.script = base / SCRIPT.name
        shutil.copyfile(SCRIPT, self.script)
        self.env = {"HOME": str(base), "PATH": "/usr/bin:/bin", "CASE": "ok"}
        for name in ("claude", "codex", "jspace"):
            binary = base / ("mock " + name)
            binary.write_text("#!/bin/sh\nexec " + shlex.join([*PYTHON, str(HERE), name]) + ' "$@"\n')
            binary.chmod(0o700)
        self.settings = {
            "workbench": str(base / "work $(not-a-command)"),
            "jspace": str(base / "mock jspace"), "gbrain": str(base / "mock gbrain"),
            "claude": {"bin": str(base / "mock claude"), "projects": ["alpha", "beta"]},
            "codex": {"bin": str(base / "mock codex"), "projects": ["beta"]},
        }
        (base / "hosts.json").write_text(json.dumps(self.settings))
        (base / "hosts.json").chmod(0o600)

    def invoke(self, host, *args, case="ok", tty=True):
        master, slave = pty.openpty()
        try:
            result = subprocess.run([*PYTHON, self.script, "launch", host, *args], cwd=self.cwd,
                                    stdin=slave if tty else subprocess.DEVNULL, stdout=slave, stderr=slave,
                                    env={**self.env, "CASE": case}, timeout=10)
        finally:
            os.close(master)
            os.close(slave)
        self.assertFalse(list(self.base.glob(".once-*")))
        self.assertFalse(list(self.cwd.iterdir()))
        return result.returncode

    def test_each_host_exact_argv_one_envelope(self):
        for host in ("claude", "codex"):
            self.assertEqual(self.invoke(host), 0)
            args, runs = json.loads((self.base / "result").read_text())
            self.assertEqual(args, ["--no-daemon"] if host == "codex" else [])
            self.assertEqual(runs, [[0, json.dumps(GOOD) + "\n", ""], [0, "", ""]])
            self.assertEqual(json.loads((self.base / "argv").read_text()), [
                ["context", "project-start", "--dir", self.settings["workbench"], "--projects",
                 ",".join(self.settings[host]["projects"]), "--harness", host, "--interactive"],
                str(self.cwd), self.settings["gbrain"]])

    def test_reject_args_headless_and_ci(self):
        for host, arg in (("claude", "-p"), ("codex", "exec"), ("codex", "--cd"), ("unknown", "")):
            self.assertNotEqual(self.invoke(host, arg), 0)
        self.assertNotEqual(self.invoke("claude", tty=False), 0)
        self.env["CI"] = "true"
        self.assertNotEqual(self.invoke("codex"), 0)
        self.assertFalse((self.base / "result").exists())

    def test_no_launch_no_delivery_and_no_user_config_write(self):
        target = self.base / "hosts.json"
        original = target.read_bytes()
        for host in ("claude", "codex"):
            event = {"hook_event_name": "SessionStart", "session_id": "s", "source": "startup", "cwd": str(self.cwd)}
            result = subprocess.run([*PYTHON, self.script, "hook", host], env=self.env, cwd=self.cwd,
                                    input=json.dumps(event).encode(), capture_output=True, timeout=3)
            self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"", b""))
        self.assertFalse((self.base / "argv").exists())
        self.assertEqual(target.read_bytes(), original)
        target.chmod(0o644)
        self.assertNotEqual(self.invoke("claude"), 0)
        target.rename(self.base / "public.json")
        target.symlink_to(self.base / "public.json")
        self.assertNotEqual(self.invoke("codex"), 0)

    def test_silent_invalid_event_or_unusable_output(self):
        for case in ("resume", "compact", "clear", "fork", "wrong-cwd", "other-process-cwd", "malformed",
                     "subagent", "disabled", "expired", "public", "spoofed", "stalled", "bad", "empty", "error", "control"):
            with self.subTest(case=case):
                self.assertEqual(self.invoke("claude", case=case), 0)
                self.assertEqual(json.loads((self.base / "result").read_text()), [[], [[0, "", ""]]])
                called = self.base / "argv"
                self.assertEqual(called.exists(), case in ("bad", "empty", "error", "control"))
                if called.exists():
                    called.unlink()


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] in ("claude", "codex", "jspace"):
        fixture(sys.argv[1])
    else:
        unittest.main()
