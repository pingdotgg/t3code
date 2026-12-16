#!/usr/bin/env python3
"""Post-edit hook: syntax-check the files an agent just wrote and hand any error straight back.

Reads one hook payload on stdin (Claude Code PostToolUse, Gemini CLI AfterTool, or any shape
guard.py understands), runs `eng check-file` on the written paths, and on failure prints the errors
to stderr and exits 2, which these harnesses feed back to the model. Anything unexpected exits 0:
this hook informs, it must never wedge a session.
"""
import os
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import guard  # noqa: E402


def eng_binary():
    override = os.environ.get("INVINCIBLE_ENG")
    if override:
        return override
    return str(HERE.parent / "bin" / "eng")


def main():
    try:
        import json
        payload = json.load(sys.stdin)
        if not isinstance(payload, dict):
            return 0
        _, command, paths = guard.extract(payload)
        if not paths:
            return 0
        top = subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True, text=True, timeout=15)
        root = top.stdout.strip() if top.returncode == 0 else os.getcwd()
        res = subprocess.run([eng_binary(), "--root", root, "check-file", *paths],
                             capture_output=True, text=True, timeout=300)
    except Exception:
        return 0
    if res.returncode == 1:
        print((res.stdout + res.stderr).strip(), file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
