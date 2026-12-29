# Tandem routines and capture

Controlled by `tandemRoutinesEnabled` (on by default, with a switch to turn it off in Settings →
Tandem), on top of the `desktop_control` flag. The tools are in
[routineTools.ts](../../apps/server/src/mcp/toolkits/desktop/routineTools.ts), the store and capture
in [TandemRoutines.ts](../../apps/server/src/desktopControl/TandemRoutines.ts).

- A routine is `desktop_act` text, not a second automation language. It replays through
  `DesktopControl.act`, so the user's stop, pill steering and permissions apply unchanged.
- Saving checks syntax only. Coordinates are pixels of one display's screenshot, so they are checked
  when the routine runs.
- Idempotency keys live in memory: they cover a retry, not a server restart.
- Routines are in `<stateDir>/tandem-routines.json`, captures in `<stateDir>/tandem-captures/`.
  Captures are files rather than MCP images so they can be attached or uploaded elsewhere.

## Phones

Routines and capture add no phone tools. An Android phone on wireless ADB is an ordinary physical
device to `device_list`, `device_open`, `device_screenshot` and `device_close`, listed once
`adb devices` shows it as `device`.

The device hub splits `adb devices -l` on whitespace, so a phone whose mDNS serial holds a space
(`… (2)._adb-tls-connect._tcp`, from a duplicate name) is missing from its list. The Hub's own
fallback listing reads it, but only runs when `avdmanager` fails. Reconnecting the phone by
`IP:port` with `adb connect` avoids it.
