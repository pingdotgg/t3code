## 2026-12-12 — Command launchers no longer depend on startup order

- Maintenance for macOS and Linux: each part of the server that runs commands now takes the process launcher set up for it, never the one another part set up first. Windows still shares one command worker (AB#12256).
- Maintenance: two tests of command time limits no longer fail when a Windows test machine starts a process slowly (AB#12494).
- Maintenance: the test that keeps background Git apart from user Git waits for every start, so checks on a Mac no longer fail on a slow lookup (AB#11657).
