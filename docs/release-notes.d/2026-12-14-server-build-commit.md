## 2026-12-14 — Servers report the commit they run

- `t3_environment_read` and the server's `server-runtime.json` now show the `main` commit a server was built from (`serverCommitSha`), whether the build has changes beyond it (`buildDirty`), and its `gitVersion`, so you can tell whether a machine already runs a fix.
