# Invincible Wrangler

An unofficial build of [T3 Code](https://github.com/pingdotgg/t3code), the open-source app for running coding agents
on your own machines, kept as a thin layer on top of upstream so it takes upstream's fixes as they land.

**Unofficial.** Derived from the T3 Code source code (MIT). Not affiliated with, endorsed by or maintained by
T3 Tools, Inc. All credit for the app itself goes to its authors; please report upstream bugs to them, not here.

## What is different

- Its own name (Invincible Wrangler, where the app shows it), icons, app ids, ports, home folder (`~/.invincible-app`)
  and command (`invapp`), so it never shares state with a T3 Code on the same machine.
- T3's hosted services, telemetry, store links and self-update are off; nothing built here reaches T3's servers.
- Deployment and release tooling for the owner's own machines (`fork/`).

Everything else is upstream's. [`FORK.md`](../FORK.md) lists every upstream file this repository edits, and why.

## Staying close to upstream

`fork/upstream-merge.sh` merges upstream's `main` and checks the fork's few edits still hold. A release is refused
unless the full test suite passed for that exact commit (`fork/release-ultra.sh`, `fork/ultra/gate.sh`).

## License

MIT, as upstream. See [`LICENSE`](../LICENSE) and [`third-party-licenses/`](../third-party-licenses/).
