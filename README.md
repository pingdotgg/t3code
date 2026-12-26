# T3 Code v2 (Rust)

A native, resource-frugal rebuild of [T3 Code](https://github.com/pingdotgg/t3code): the same app,
features and wire contracts, with the desktop client and the server written in **Rust** instead of
Electron + Node/TypeScript.

- **Desktop client** — `apps/desktop-gpui/`, built with [GPUI](https://gpui.rs) (the UI framework
  behind Zed). One binary: `t3-desktop`.
- **Server** — `server-rs/`, a single Rust binary (`t3code`, installed as `t3code-server`) that
  speaks the same WebSocket RPC, HTTP surface and SQLite schema as the original server.
- No Electron, no Node, no TypeScript at runtime.

## Download and install

Releases are published on the [Releases page](../../releases) for every `v*` tag.

| Platform | Asset | Install |
| --- | --- | --- |
| Fedora / RHEL / openSUSE (dnf, zypper) | `t3code-v2-<ver>-1.x86_64.rpm` | `sudo dnf install ./t3code-v2-<ver>-1.x86_64.rpm` |
| Debian / Ubuntu (apt) | `t3code-v2_<ver>_amd64.deb` | `sudo apt install ./t3code-v2_<ver>_amd64.deb` |
| Any Linux (portable) | `T3Code-v2-<ver>-x86_64.AppImage` | `chmod +x` and run (needs FUSE, or `--appimage-extract-and-run`) |
| Windows x64 (portable) | `T3Code-v2-<ver>-windows-x64.zip` | Unzip and run `t3-desktop.exe` |

The packaged app installs two binaries, `/usr/bin/t3-desktop` (client) and `/usr/bin/t3code-server`
(server). The client finds the server next to itself, so the AppImage and the Windows zip are
self-contained folders. `T3_SERVER_BIN` overrides the server path; `T3CODE_HOME` overrides the
state directory (default `~/.t3-gpui`, separate from Electron T3 Code's `~/.t3`).

Runtime dependencies (also declared in the RPM/DEB): GTK 3, WebKitGTK 4.1, Vulkan loader,
xkbcommon-x11, libxcb, EGL, GBM, PipeWire, ALSA, fontconfig.

## Build from source

Fedora:

```
sudo dnf install -y pkgconf-pkg-config gcc gtk3-devel webkit2gtk4.1-devel \
  libxkbcommon-x11-devel libxcb-devel mesa-libEGL-devel mesa-libgbm-devel \
  pipewire-devel clang-devel alsa-lib-devel fontconfig-devel
```

Ubuntu 24.04 / Debian: `pkg-config libgtk-3-dev libwebkit2gtk-4.1-dev libxkbcommon-x11-dev
libxcb1-dev libegl-dev libgbm-dev libpipewire-0.3-dev libclang-dev libasound2-dev
libfontconfig-dev`.

Toolchain: Rust 1.99.1 (`rustup`, with `rustfmt` + `clippy`) and Zig 0.15.2 on `PATH`
(`libghostty-vt-sys` builds Ghostty with `zig build` on the first build; that step clones Ghostty
and needs network access once).

```
# Server
cd server-rs
cargo build --locked --release            # target/release/t3code

# Desktop client
cd apps/desktop-gpui
T3CODE_APP_VERSION=2.0.0 cargo build --locked --release   # target/release/t3-desktop

# Linux packages (AppImage, RPM, DEB) → dist/
./packaging/build-packages.sh
```

Or run the client against the server without packaging:

```
apps/desktop-gpui/target/release/t3-desktop      # finds t3code/t3code-server next to it
# or
T3_SERVER_BIN="$PWD/server-rs/target/release/t3code" apps/desktop-gpui/target/release/t3-desktop
```

## Layout

| Path | What it is | License |
| --- | --- | --- |
| `apps/desktop-gpui/` | Native desktop client (GPUI). `src/`, `assets/`, `tools/`, patched crates in `vendor/` | MIT |
| `server-rs/` | Rust backend `t3code-server` | AGPL-3.0-only; T3-derived parts MIT (see `server-rs/COMPONENT-LICENSES.md`) |
| `packaging/` | Desktop entry, icon, AppRun, nfpm config (RPM/DEB) and `build-packages.sh` | MIT |
| `docs/v2-rust.md` | Architecture, build, upstream-sync notes | MIT |
| `.github/workflows/` | `ci.yml` (tests) and `release.yml` (tagged release builds) | — |

The repository root is the Rust-only tree. The original TypeScript monorepo is not part of `main`;
it remains reachable through the `upstream` remote (`pingdotgg/t3code`) and the `upstream-main`
branch for porting features.

## Releases

`.github/workflows/release.yml` runs on tags `v*` (or manually via *workflow_dispatch* with a
version) and builds, on GitHub-hosted runners:

1. **Linux** (`ubuntu-24.04`): `t3code-server` and `t3-desktop` in release mode, then
   `packaging/build-packages.sh` produces the AppImage (appimagetool), RPM and DEB (nfpm), and
   attaches them to the GitHub Release.
2. **Windows** (`windows-latest`): `t3code-server.exe` + `t3-desktop.exe`, zipped and attached.

```
git tag v2.0.0 && git push origin v2.0.0
```

## License

The client and packaging are MIT (see `LICENSE`). `server-rs` is AGPL-3.0-only with T3 Code-derived
material under MIT; see `server-rs/LICENSE`, `server-rs/LICENSING.md` and
`server-rs/COMPONENT-LICENSES.md`.
