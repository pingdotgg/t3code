# Architecture

The native macOS client connects to Conn Server using the shared Rust core.

## System overview

```text
┌───────────────────────────────────────────────────────────────────────────┐
│ conn-gpui (native macOS GPUI binary)                                      │
│                                                                           │
│  ┌─────────────────────────────────────────────────────────────────────┐  │
│  │ conn-app (GPUI UI thread — Metal 120fps, no Tokio on main thread)   │  │
│  │  • Window chrome + AppKit 44px traffic lights + native vibrancy     │  │
│  │  • Workspace rail + Thread sidebar + 44px transparent header        │  │
│  │  • Chat timeline (Markdown, superheroicons, work log, approvals)    │  │
│  │  • Composer + BranchToolbar + Cmd+K palette + Settings modal        │  │
│  │  • Right panel: Files, Diff, Terminal (alacritty_terminal), Browser │  │
│  └───────────────▲────────────────────────────────────┬────────────────┘  │
│                  │ bounded channel (events/snapshots) │ commands          │
│  ┌───────────────┴────────────────────────────────────▼────────────────┐  │
│  │ conn-state (pure Rust reducers)     conn-theme (tokens -> Hsla)     │  │
│  └───────────────▲─────────────────────────────────────────────────────┘  │
│                  │                                                        │
│  ┌───────────────┴─────────────────────────────────────────────────────┐  │
│  │ conn-client (dedicated Tokio runtime)   conn-orbit (Gateway + WSS)  │  │
│  │  • tokio-tungstenite /ws?orchestrationProtocol=2                    │  │
│  │  • conn-wire (FromClient, FromServer, Ack, Ping/Pong, frame_parts)  │  │
│  │  • conn-contract (rpc::*, OrchestrationV2Command, ids)              │  │
│  │  • Orbit Gateway HTTPS + Reverb WSS via rustls-platform-verifier    │  │
│  └───────────────▲─────────────────────────────────────────────────────┘  │
│                  │ WebSocket / HTTP                                       │
│  ┌───────────────┴─────────────────────────────────────────────────────┐  │
│  │ conn-web (on-demand CEF via cef-rs + dlopen loader)        │  │
│  │  • Embedded Chromium browser panel + DevTools/CDP + sealed HTML     │  │
│  └─────────────────────────────────────────────────────────────────────┘  │
└──────────────────┼────────────────────────────────────────────────────────┘
                   │
                   ▼
         Conn Server (apps/conn-server)
```

## Key architectural constraints

1. **GPUI main thread stays non-blocking:** GPUI runs on macOS's main thread without Tokio. Spawn a dedicated Tokio runtime in `conn-client` and communicate via bounded async/sync channels, notifying GPUI entities on incoming updates.
2. **Effect RPC protocol fidelity:** `conn-server` speaks Effect 4 RPC over `/ws?orchestrationProtocol=2`:
   - Send `FromClient::Request` with monotonic numeric `RequestId::Number`.
   - Reply with `FromClient::Ack { request_id }` after receiving each `FromServer::Chunk` so streams do not stall.
   - Send `FromClient::Ping` periodically and expect `FromServer::Pong`.
   - Reassemble split frames using `conn_wire::frame_parts` when present.
   - Check `apps/conn-server/crates/conn-wire/src/lib.rs` and `apps/conn-server/crates/conn-server/tools/effect-client.mjs` for exact handshake & auth details.
3. **CEF overlay limitation:** Native CEF views cannot be painted under GPUI popovers/menus (`docs/gpui-port.md` in `.refs/threadbear`). Keep menus/popovers in separate popup windows or hide/freeze the browser panel while floating UI overlaps it. Inject annotation overlays inside the page DOM via CDP rather than trying to paint GPUI on top of CEF.
4. **Vendored GPUI patches:** Start with published `gpui-kit = "=0.9.0"`. If macOS text selection, popup menu spacing, long dictated paste scroll, or file drag hits a known bug, inspect `.refs/threadbear/desktop/vendor/` before inventing a workaround.
