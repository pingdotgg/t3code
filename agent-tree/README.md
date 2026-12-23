# Agent tree

A personal build of [T3 Code](https://github.com/pingdotgg/t3code) that adds a live tree of
subagents below the thread details card. Not affiliated with T3 Tools.

After T3 Code updates itself, run this in a PowerShell window outside T3 Code:

```powershell
powershell -ExecutionPolicy Bypass -File agent-tree\update.ps1
```

It moves this branch onto the installed release, tests and builds it, waits for you to quit T3 Code,
then installs. If the change no longer fits the release, it stops before touching the app.
Undo with `agent-tree\install.ps1 -Restore`. Windows only.
