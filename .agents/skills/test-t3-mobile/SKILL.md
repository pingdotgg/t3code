---
name: test-t3-mobile
description: Use when a Halo iOS change needs native runtime verification of launch, navigation, layout, pairing, or platform integration.
---

# Verify Halo on iOS

Start with focused tests, configuration checks, and CI. Use a local iOS Simulator only when a runtime check is necessary to verify the affected behavior. A missing T3 Device panel or AgentDevice session is never a blocker. Use iOS only.

## Prepare the local simulator

The primary agent owns the simulator and any dev servers. List devices with `xcrun simctl list devices booted` and `xcrun simctl list devices available`. Reuse the repository's shared simulator and target its exact UDID. Record whether it was already in use before starting it.

Check that local Xcode is available, then boot the selected simulator if needed. Install the dev client with the shared native cache disabled so the installer uses a local artifact or local Xcode build.

```bash
xcrun xcodebuild -version
xcrun simctl boot "$simulator_udid" # If shut down.
T3_NATIVE_CLIENT_CACHE=off vp run mobile:install ios "$simulator_udid"
```

If the Xcode check fails, stop the native build path. This verification uses local builds only.

## Launch and exercise the change

Reuse Metro for this checkout or run `vp run dev:client` from `apps/mobile`. Open the development-client URL printed by Metro with `xcrun simctl openurl "$simulator_udid" "$dev_client_url"`. Use the local Simulator UI for interaction and `xcrun simctl io "$simulator_udid" screenshot <path>` for evidence.

For server-backed flows, run `vp run dev` against this worktree's ignored `.t3` state. Use the actual port from the dev runner and the free Replay provider. Keep the live `~/.t3/userdata` untouched. If seeding records is necessary, use the [SQLite fixture reference](../test-t3-app/references/sqlite-fixtures.md) and stop the server before writing fixtures. Pair Halo Dev to that disposable backend from the repo root:

```bash
.agents/skills/test-t3-mobile/scripts/pair-client.sh \
  "$server_port" "$base_dir" "http://127.0.0.1:$server_port" \
  --simulator "$simulator_udid"
```

Walk the changed flow and inspect the rendered result for any user-visible change that needs simulator verification. If a necessary simulator check cannot run, report the specific missing evidence and the other checks that passed.

Stop the Metro and backend processes started for the task. Shut down the selected simulator when the task no longer needs it. Preserve unrelated processes and devices. Delete only a simulator created for this task, following `AGENTS.md`.
