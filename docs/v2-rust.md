# T3 Code v2 (Rust)

A resource-frugal rebuild of T3 Code: the same app, features and wire contracts, with the
desktop client and the server written in Rust instead of Electron + Node.

## Layout

| Path | What it is | License |
| --- | --- | --- |
| `apps/desktop-gpui/` | Native desktop client (GPUI, one binary `t3-desktop`) | MIT (upstream) |
| `server-rs/` | Rust backend (`t3code-server`), same WebSocket RPC, HTTP surface and SQLite schema as `apps/server` | AGPL-3.0-only (see `server-rs/LICENSE`, `server-rs/COMPONENT-LICENSES.md`) |
| everything else | Upstream TypeScript monorepo, unmodified | MIT |

The Rust code only adds new directories; upstream files are left alone so upstream can be merged
without conflicts.

## Build (Fedora / Linux)

System libraries (names for Fedora; see `.github/workflows/desktop-gpui.yml` for Ubuntu):

```
sudo dnf install -y pkgconf-pkg-config gcc gtk3-devel webkit2gtk4.1-devel \
  libxkbcommon-x11-devel libxcb-devel mesa-libEGL-devel mesa-libgbm-devel \
  pipewire-devel clang-devel alsa-lib-devel fontconfig-devel
```

Toolchain: Rust 1.99.1 (`rustup`, with `rustfmt` + `clippy`) and Zig 0.15.2 on `PATH`
(`libghostty-vt-sys` builds Ghostty with `zig build` on the first build).

```
# desktop client
cd apps/desktop-gpui
cargo build --locked            # binary: target/debug/t3-desktop

# Rust server
cd server-rs
cargo build --locked --release  # binary: target/release/t3code-server
```

Run the client with the Rust server binary:

```
cd apps/desktop-gpui
T3_SERVER_BIN="$PWD/../server-rs/target/release/t3code" \
T3CODE_HOME="$HOME/.t3-v2" \
  ./target/debug/t3-desktop
```

`T3_SERVER_BIN` makes the client spawn that binary directly with `--bootstrap-fd 0`; without it the
client falls back to Node + `apps/server` (`T3_NODE_BIN` / `T3_SERVER_ENTRY` override that).
`T3_SERVER_URL` + `T3_SERVER_TOKEN` attach to an already-running server instead. A T3 home can
only be owned by one running server, so use a separate `T3CODE_HOME` while Electron T3 is open.

## Staying in sync with upstream

- `origin` = this fork, `upstream` = `pingdotgg/t3code`, `phillip` = GPUI client branch source.
- Merge upstream regularly (`git fetch upstream && git merge upstream/main`); Rust additions do not
  touch upstream files.
- Every client-visible upstream change needs a matching change in `apps/desktop-gpui` (the GPUI
  branch's commit history shows how earlier changes were ported). `apps/web` is the reference UI.
- `apps/desktop-gpui/src/settings/contract.json` is generated from the web settings code by
  `.github/workflows/desktop-gpui-settings-contract.yml`; regenerate it when settings change.
- The Rust server must match upstream contracts and migrations; run the parity/contract checks
  before claiming sync.
