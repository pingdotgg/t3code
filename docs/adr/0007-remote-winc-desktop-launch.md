---
status: accepted
---

# Remote Winc opens through a desktop-local launch IPC

Winc's remote entry is the `winc ssh://...` command-line argument, not an OS-registered
remote URL scheme. T3's remote editor path opens URL schemes through `openExternal`, so Winc
cannot be added as a `remoteScheme` without generating a URL Winc rejects.

## Decision

- Remote Winc is launched by the T3 desktop main process, not by the environment server or
  browser renderer. The renderer sends a structured editor launch request; the main process
  resolves the local `winc` executable and constructs the `ssh://` argument.
- The IPC accepts only a known editor ID and structured host, username, path, and optional
  position fields. It does not accept a command, argument array, or URL from the renderer.
- Existing VS Code, Zed, and JetBrains remote opens continue to use their URL schemes. Winc is
  the first desktop-launched remote editor; local Winc continues through the environment's
  normal editor launcher.
- Winc is not bundled or auto-installed. T3 detects an existing installation through `winc` on
  PATH, the macOS `winc.app` bundle, Winc's standard Windows installer directories
  (`%LOCALAPPDATA%\Programs\winc`, `%ProgramFiles%\winc`), and the standard Linux binary
  directories. When an install-root `winc.exe` exists, Windows launches it directly with
  `--launcher` instead of running the `.cmd` shim. Winc's SSH Remote module must be enabled
  for remote opens.
- Web and mobile clients do not offer remote Winc; they have no desktop process to launch.

## Consequences

- The desktop preload and IPC layer gain a new security-sensitive entry point that must be
  covered by allowlist tests.
- Remote Winc is unavailable when the desktop cannot resolve `winc` or the environment has no
  SSH route. Portable ZIP and AppImage installs that are not on PATH cannot be discovered.
- Winc's SSH server deployment and credential prompts stay inside Winc; T3 only hands it the
  target and does not inspect or modify Winc's SSH configuration.
- T3 does not distribute Winc's application code, but its Open in editor picker includes the
  Winc app logo copied from the upstream GPL-3.0-or-later repository. The logo and license
  notice are recorded in `third-party-licenses.config.json`.
