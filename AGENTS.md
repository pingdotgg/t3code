# Working on Conn

Conn has three apps. The [desktop](apps/conn-gpui/AGENTS.md) and [server](apps/conn-server/AGENTS.md) have their own engineering instructions. Use the [iPhone guide](apps/ios/README.md) for SwiftUI, UniFFI and Xcode. Follow direct maintainer requests when they change a repository convention.

## Workspaces

- `crates/` is the shared Rust workspace. Desktop and iOS use it. A change to a wire type belongs in the server's `conn-contract` or `conn-wire` crate. Check both clients when changing protocol behavior. Preserve compatibility with installed clients and saved state.
- `apps/conn-gpui/` is the macOS workspace. Its bundled web panels live in `panels/` and are built with their pinned Bun versions. The reusable template lives in `tools/panel-starter/`.
- `apps/ios/` contains the SwiftUI app and the scripts that build its Rust bindings. Regenerate its Xcode project when changing `project.yml` and commit both.
- `apps/conn-server/` has a separate workspace and lockfile. Keep the server and its Linux releases independent of desktop dependencies.
- `tools/design-labs/` contains the desktop and iPhone design mocks and their shared fixtures. Run them with their own npm package. Check affected labs locally. They have no CI jobs.
- Compare upstream providers on demand with the [provider audit](.agents/skills/audit-t3-providers/SKILL.md). Its checkout and dependencies are separate from regular development and CI.

## Build and verification

Run focused tests during development. For shared Rust changes, run `cargo fmt --all -- --check`, `cargo clippy --locked --workspace --all-targets -- -D warnings`, and `cargo test --locked --workspace` at the root. Use the app's own commands for app changes. Verify desktop panel changes in the packaged app as well as in the panel. Keep evidence of user-visible changes with the review.

Build Apple apps in nick-vm using a task checkout under `~/apps`. Follow the VM host's shared build rules. Build from the command line into that checkout, create a simulator for this task, pass its UDID to each iOS build or test, and delete it afterwards. Take `/tmp/vm-gui.lock` for GUI actions and release it after each one. Leave other people's simulator sessions, Xcode, and apps alone.

Use a separate state directory and disposable projects for server tests. Never start a test server on an installed server's database, pairing credentials or provider accounts. Track the processes you start and stop only those processes. Keep user state and build products out of Git.

Use a separate worktree for concurrent work. Do not force-push main. Open a pull request only when asked. Explain the problem, the change and how you verified it. Keep plans, scratch files and review screenshots out of the source tree.
