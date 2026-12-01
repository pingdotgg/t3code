# conn-client

WebSocket and HTTP RPC transport talking to `conn-server` (`apps/server`).

- **Uses:** `conn-ws` (Effect RPC framing, `Ack`, `Ping`/`Pong`, `frame_parts`) and `conn-contract` (typed `rpc::*` schemas, `ORCHESTRATION_PROTOCOL_VERSION`).
- **Must not depend on:** `gpui` or `gpui-kit`.
- **References:** `apps/server/crates/conn-ws/src/lib.rs`, `apps/server/crates/conn-server/tools/effect-client.mjs`, `.refs/threadbear/desktop/client/src/runner.rs`.
