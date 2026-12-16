#!/usr/bin/env python3
"""Claude Code entry point for guard.py; kept so .claude/settings.json written by 1.2.0 keeps working."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import guard  # noqa: E402

if __name__ == "__main__":
    sys.exit(guard.main(["--harness", "claude"]))
