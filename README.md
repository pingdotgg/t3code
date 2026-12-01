# Conn

Conn runs coding-agent threads on a Rust server. The Mac and iPhone apps connect to the same server to start a thread, follow its work, and answer agent requests.

| App | Implementation | Build and run |
| --- | --- | --- |
| Desktop | Rust and GPUI on macOS, with an embedded browser and bundled web panels | [Desktop guide](apps/conn-gpui/README.md) |
| iOS | SwiftUI with Swift bindings to the shared Rust client | [iPhone guide](apps/ios/README.md) |
| Server | Rust, with adapters for Codex, Claude, Grok and Antigravity | [Server guide](apps/conn-server/README.md) |

The two clients share the [Rust crates](crates/). The server owns the [wire protocol and contract](apps/conn-server/crates/conn-contract/). The root, desktop, and server have separate Cargo workspaces so Linux server builds stay independent of macOS dependencies.

## Development

The root `t3.json` supplies the project actions that installed Conn clients can import. Those actions run the shared-core tests and server checks.

- Run `cargo test --locked --workspace` at the root for the shared core.
- Run `apps/conn-server/tools/check.sh` for the server and `apps/conn-gpui/scripts/check.sh` on macOS for the desktop. The iPhone guide covers bindings, the simulator, and the Xcode tests.
- Run `npm ci --prefix tools/design-labs`, then open the [desktop lab](tools/design-labs/lab-gpui/) with `npm --prefix tools/design-labs run lab:gpui` or the [iPhone lab](tools/design-labs/lab-ios/) with `npm --prefix tools/design-labs run lab:ios`. Both labs use local fixtures.
- The Mac app ships the panels listed in its [bundle manifest](apps/conn-gpui/panels/bundled-panels.txt). Use the [panel starter](tools/panel-starter/README.md) to create a panel.

For provider maintenance, the [audit guide](.agents/skills/audit-t3-providers/SKILL.md) explains how to inspect upstream T3 Code, compare recorded provider behavior, and port a change into Conn Server. The upstream checkout is only needed for an audit.

Conn originated in T3 Code. The [MIT license](LICENSE) includes the original copyright notice.
