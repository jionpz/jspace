"""Restore this checkout's pinned JStack workflow from its public Git source."""
import json
import os
import re
import subprocess
import sys
import tempfile
from pathlib import Path

UPSTREAM = "https://github.com/jionpz/jstack.git"
CAS_TOOL = "b5df3c02102b193a697544ff0a4cbbe2abf8bfd3"


def main():
    repo = Path(__file__).resolve().parents[1]
    lock_path = Path(".jstack/lock.json")
    lock = json.loads((repo / lock_path).read_bytes())
    workflow = lock["jstack"]["commit"]
    if lock.get("vendor_mode") != "cas" or not re.fullmatch(r"[0-9a-f]{40}", workflow):
        sys.exit("Expected a CAS lock with a full JStack commit in .jstack/lock.json")

    with tempfile.TemporaryDirectory(prefix="jspace-jstack-") as tmp:
        tool = Path(tmp) / "tool"
        seed = Path(tmp) / "locked-source"
        subprocess.check_call(["git", "init", "-q", tool])
        git = ["git", "-C", tool]
        subprocess.check_call([*git, "config", "core.autocrlf", "false"])
        subprocess.check_call([*git, "fetch", "-q", "--depth=1", "--no-tags", UPSTREAM, CAS_TOOL, workflow])
        subprocess.check_call([*git, "checkout", "-q", "--detach", CAS_TOOL])
        subprocess.check_call([*git, "worktree", "add", "-q", "--detach", seed, workflow])

        # This upstream revision also committed its own installed workflow.
        if json.loads((seed / lock_path).read_bytes())["vendor"] != lock["vendor"]:
            sys.exit("The locked JStack checkout's vendor does not match the JSpace lock")
        jstack = tool / "jstack"
        subprocess.check_call([jstack, "migrate-cas", "--repo", seed], stdout=subprocess.DEVNULL)
        subprocess.check_call([jstack, "hydrate", "--repo", repo])
        # doctor also scans user-level installs. Check this project against its real CAS.
        doctor_home = Path(tmp) / "home"
        doctor_home.mkdir()
        cache_home = Path(os.environ.get("XDG_CACHE_HOME") or "~/.cache").expanduser()
        cas = Path(os.environ.get("JSTACK_CAS_DIR") or cache_home / "jstack/cas").expanduser().resolve()
        subprocess.check_call(
            [jstack, "doctor", "--repo", repo],
            env={"HOME": str(doctor_home), "PATH": os.environ["PATH"], "JSTACK_CAS_DIR": str(cas)},
        )


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        sys.exit(error.returncode)
