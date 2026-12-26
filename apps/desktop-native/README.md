# t3-desktop-native (experiment)

An experimental **native desktop GUI for T3 Code written in Rust with no webview**.
The shipping desktop app is Electron (Chromium in every window); this crate renders
the same T3 Code server UI with [iced](https://iced.rs) (wgpu, native widgets) instead,
which cuts idle RAM from ~1.4 GB across 6 Electron processes to ~330 MB in a single
process on Windows.

It talks to the exact same server as the web/desktop/mobile clients: the effect-RPC
WebSocket protocol on `/ws` plus the `/api/auth/*` bootstrap endpoints. No server
changes are required.

## Status

Vertical slice, not production-ready:

- Auth: one-time bootstrap token -> browser-session cookie -> single-use WS ticket.
- RPC: `server.probe`, `projects.listEntries`, `orchestration.subscribeShell`
  (project list), `orchestration.searchThreads`, `orchestration.launchThread`,
  `orchestration.subscribeThread` (live event stream), `orchestration.dispatchCommand`
  (`message.dispatch`).
- UI: connect form, project list, thread search, thread view (snapshot + live
  `user_message` / `assistant_message` events), composer.

Not implemented yet: approvals, tool-call rendering, diffs, terminals, previews,
checkpoints, settings, markdown polish, remote/T3 Connect.

## Build & run

```sh
cargo build --release
# GUI:
./target/release/t3-desktop-native
# Headless protocol smoke test against a running server:
./target/release/t3-desktop-native --headless \
  --url http://127.0.0.1:8791 --token <one-time-token-from-`t3-serve`> \
  --cwd "C:\path\to\project" --prompt "Say hi" --seconds 20
```

Start a test server without touching your real data dir:

```sh
T3CODE_HOME=/tmp/t3home t3 --auto-bootstrap-project-from-cwd --port 8791 --no-browser /path/to/project
```

## Wire protocol notes

Frames are JSON text frames. Client request:

```json
{"_tag":"Request","id":1,"tag":"server.probe","payload":{},"headers":[]}
```

Server replies: `{"_tag":"Chunk","requestId":1,"values":[...]}` for streams,
`{"_tag":"Exit","requestId":1,"exit":{"_tag":"Success","value":...}}` at the end.
Large frames (>48 KiB) arrive split into parts prefixed with U+001E; join before parsing.
The upgrade URL is `/ws?orchestrationProtocol=2&frameParts=1&wsTicket=<ticket>`.
