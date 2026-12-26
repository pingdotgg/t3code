# T3 Code v2 (Rust)

A resource-frugal rebuild of T3 Code: the same app, features and wire contracts, with the
desktop client and the server written in Rust instead of Electron + Node.

## Layout

| Path | What it is | License |
| --- | --- | --- |
| `apps/desktop-gpui/` | Native desktop client (GPUI, one binary `t3-desktop`) | MIT (upstream) |
| `server-rs/` | Rust backend (`t3code-server`), same WebSocket RPC, HTTP surface and SQLite schema as upstream `apps/server` | AGPL-3.0-only (see `server-rs/LICENSE`, `server-rs/COMPONENT-LICENSES.md`) |
| `packaging/` | Linux packaging assets: desktop entry, icon, AppRun, nfpm config (RPM/DEB), `build-packages.sh` | MIT |
| `.github/workflows/` | `ci.yml`: tests; `release.yml`: tagged release builds | — |

The default branch is this Rust-only tree. The upstream TypeScript monorepo is not in it; it is
reachable via the `upstream` remote (`pingdotgg/t3code`) and the `upstream-main` branch reference.

## Build (Fedora / Linux)

System libraries (names for Fedora; see `.github/workflows/ci.yml` for Ubuntu):

```
sudo dnf install -y pkgconf-pkg-config gcc gtk3-devel webkit2gtk4.1-devel \
  libxkbcommon-x11-devel libxcb-devel mesa-libEGL-devel mesa-libgbm-devel \
  pipewire-devel clang-devel alsa-lib-devel fontconfig-devel
```

Toolchain: Rust 1.99.1 (`rustup`, with `rustfmt` + `clippy`) and Zig 0.15.2 on `PATH`
(`libghostty-vt-sys` builds Ghostty with `zig build` on the first build; that step clones Ghostty
from GitHub, so it needs network once).

```
# Rust server
cd server-rs
cargo build --locked --release            # binary: target/release/t3code

# desktop client
cd apps/desktop-gpui
T3CODE_APP_VERSION=2.0.0 cargo build --locked --release   # binary: target/release/t3-desktop
```

## Run

The client launches a server child process (`src/backend.rs`). Server discovery order:

1. `T3_SERVER_BIN` — explicit path to a self-contained server binary.
2. `t3code-server` / `t3code` beside the client executable (`.exe` on Windows) — this is how the
   packages, AppImage and Windows zip work.
3. Node + `apps/server` fallback for source runs (`T3_NODE_BIN` / `T3_SERVER_ENTRY`).

```
# with the packaged layout (or set T3_SERVER_BIN)
T3CODE_HOME="$HOME/.t3-v2" ./target/release/t3-desktop

# or explicitly
T3_SERVER_BIN="$PWD/../server-rs/target/release/t3code" \
T3CODE_HOME="$HOME/.t3-v2" \
  ./target/release/t3-desktop
```

`T3_SERVER_URL` + `T3_SERVER_TOKEN` attach to an already-running server instead. A T3 home can
only be owned by one running server; the GPUI client defaults to `~/.t3-gpui` (Electron T3 uses
`~/.t3`), so they do not clash unless you point both at the same home.

The client also writes a `t3` CLI shim in `<T3CODE_HOME>/bin` / the CLI settings that execs the
resolved server binary (for a native server binary there is no Node or script argument).

## Packaging

`packaging/build-packages.sh` produces all Linux artifacts in `dist/` (override `VERSION`,
`CLIENT_BIN`, `SERVER_BIN`, `DIST` via env):

| Artifact | Tool | Name |
| --- | --- | --- |
| AppImage | appimagetool (downloaded into `build/tools`, run without FUSE) | `T3Code-v2-<ver>-x86_64.AppImage` |
| RPM | nfpm v2.49.2 | `t3code-v2-<ver>-1.x86_64.rpm` |
| DEB | nfpm v2.49.2 | `t3code-v2_<ver>-1_amd64.deb` |

Packages install `/usr/bin/t3-desktop` and `/usr/bin/t3code-server` plus the desktop entry
(`com.t3tools.t3code.gpui.desktop`), icon and license notices. Version comes from `VERSION`
(default `2.0.0`); set `T3CODE_APP_VERSION` at compile time so the client reports the same version.

## Releases

`.github/workflows/release.yml` runs on tags `v*` (or manually with a version):

- Linux (`ubuntu-24.04`): builds both crates in release mode, runs `packaging/build-packages.sh`,
  smoke-extracts the AppImage, and attaches the AppImage, RPM and DEB to the GitHub Release.
- Windows (`windows-latest`): builds both crates, stages `t3code-server.exe` beside
  `t3-desktop.exe` and attaches `T3Code-v2-<ver>-windows-x64.zip`.

```
git tag v2.0.0 && git push origin v2.0.0
```

## Staying in sync with upstream

- `origin` = this fork, `upstream` = `pingdotgg/t3code`, `upstream-main` = upstream's `main` tree
  (TypeScript monorepo) for reference, `phillip` = GPUI client branch source.
- To port features: `git fetch upstream`, read the diff from `upstream-main`, and implement it in
  `apps/desktop-gpui` and/or `server-rs`. `apps/desktop-gpui` is a port of the upstream GPUI
  branch; `apps/web` in `upstream-main` is the reference UI, `apps/server` the reference server.
- `apps/desktop-gpui/src/settings/contract.json` is generated from the web settings code;
  regenerate it from `upstream-main` when settings change.
- The Rust server must match upstream contracts and migrations; run the parity/contract checks
  before claiming sync.
