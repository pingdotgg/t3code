<h1 align="center">Halo</h1>

<p align="center">A mobile remote for your coding agents, by Columbus Labs.</p>

> [!IMPORTANT]
> **Halo is an unofficial fork based on the [T3 Code](https://github.com/pingdotgg/t3code) source code.**
> It is not affiliated with, endorsed by, or maintained by T3 Tools, Inc. "T3 Code" and "T3 Connect"
> are trademarks of T3 Tools, Inc. See [TRADEMARK.md](./TRADEMARK.md).

## What this is

Halo is a customized build of the T3 Code mobile app (`apps/mobile`). It connects to the official
T3 Code desktop app or `t3` server, directly over your network or through T3 Connect. The desktop
and server code in this repository is upstream's and is not distributed as part of Halo.

## Staying in sync with upstream

- `columbus/main` tracks upstream **stable release tags** (`v0.1.x`), matching the stable desktop app.
- Halo changes live on top of that branch, mostly inside `apps/mobile`.
- To update: `git fetch upstream --tags`, merge the new release tag into `columbus/main`, rebuild.

## Building

See [apps/mobile/README.md](./apps/mobile/README.md). Halo uses bundle ID `com.columbuslabs.halo`
(`.dev` / `.preview` for the other variants) and installs alongside the official app.

## License

Source code is MIT licensed, inherited from upstream ([LICENSE](./LICENSE)). The license does not
cover T3 Tools, Inc. trademarks or branding.
