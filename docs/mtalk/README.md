# mTalk Project Docs

This directory holds mTalk-specific workstream docs—separate from upstream's `docs/internals/`, `docs/operations/`, and `docs/user/` so upstream merges stay conflict-free.

For overall fork goals, invariants, and commands, see the root [README.md](../../README.md).

## Workstreams

Each initiative gets its own folder (`docs/mtalk/<workstream>/`) capturing the problem, paths considered, the decision we landed on, and what was built.

| Workstream                                                       | Status                   | Summary                                                                                                                                                                                                                                          |
| ---------------------------------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [workstreams](workstreams/README.md)                             | Built; app proof pending | Named workstreams across machines, cheap-model sorting, live lanes and actions, briefs, and a per-device off switch.                                                                                                                             |
| [remote-environments](remote-environments/README.md)             | Shipped                  | Zero-server mixed-network remote access via per-Mac Cloudflare Tunnels (`cloudflared`), local-first + Private GitHub Config Repo (`<user>/mtalk-config`) sync, and multi-route LAN/Tailscale/HTTPS failover.                                     |
| [usage-limit-recovery](usage-limit-recovery/README.md)           | Shipped                  | Limited threads get a reset time from the hub's account cooldowns, or a growing backoff, so Auto-resume picks them back up.                                                                                                                      |
| [ios-multi-window](ios-multi-window/README.md)                   | In progress              | Multiple windows on iPad and the unfolded iPhone Duo: adopt upstream t3code#35363 as the base, plus "Open in New Window" for a thread and per-window restore in v1.                                                                              |
| [fleet-usage](fleet-usage/README.md)                             | Shipped                  | One Limits view of every Claude, Codex and Gemini account on every device: full hub account rows, hub detection, sources on mobile, then a usage host chosen from a fleet panel. First step of the graphical fleet manager.                      |
| [no-project-everywhere](no-project-everywhere/README.md)         | Shipped                  | No project threads on every connected machine: the server searches for a scratch folder outside any Git work tree instead of turning No project off, and mobile and web list every connected machine.                                            |
| [ios-parakeet-dictation](ios-parakeet-dictation/README.md)       | Shipped                  | On-device Parakeet v3 dictation on iPhone and iPad through FluidAudio (CoreML), chosen under Settings → Voice → "Method on this device", plus a mic button that never disappears from the composer and explains itself when voice can't be used. |
| [composer-machine-selector](composer-machine-selector/README.md) | In progress              | Change a started thread's machine from the composer like its model: the pick is held until the next message, then the thread moves and the message runs there. Web and desktop built; mobile to do.                                              |

### Recommended Workstream Layout

For a workstream folder `docs/mtalk/<workstream>/README.md` (or split files if a workstream grows):

1. **Problem & Goal** — What friction we're solving and what "good" looks like.
2. **Upstream Prior Art** — What `pingdotgg/t3code` already has or is working on (see [Research upstream first](#research-upstream-first)), with links and status.
3. **Options Considered** — Every concrete path evaluated (e.g. Tailscale, SSH, LAN, etc.), with trade-offs and constraints.
4. **Decision** — The path we landed on and why.
5. **Implementation** — What was built, key files/entry points, and any follow-ups.

### Research upstream first

Before designing anything, search upstream for prior work. Upstream ships fast, and an open PR or discussion often has a working implementation, known bugs from reviewers, and device testing we'd otherwise redo.

```sh
gh pr list -R pingdotgg/t3code --state all --search "<keywords>" --limit 30
gh issue list -R pingdotgg/t3code --state all --search "<keywords>" --limit 30
gh search prs --repo pingdotgg/t3code "<keywords>"           # also matches PR bodies
gh pr view <n> -R pingdotgg/t3code --comments                 # reviewer findings, test reports
gh pr diff <n> -R pingdotgg/t3code
git log upstream/main --oneline -i --grep "<keyword>"         # already merged? (git fetch upstream first)
```

Also check GitHub Discussions (Ideas) on `pingdotgg/t3code`. In the workstream doc, record what you found, its status (merged / open / closed and why), and whether we adopt it, adapt it, or build our own. Prefer adopting an upstream PR over a parallel fork-only build: it keeps `sync:upstream` clean.

Once a workstream ships, update the table above and—if it changes top-level goals, invariants, or commands—the root [README.md](../../README.md).

## Fork-Only Code Layout (Zero-Conflict Zone)

Keep mTalk-specific code in dedicated directories with minimal registration hooks in upstream files:

- `docs/mtalk/` — Workstream design/decision docs
- `scripts/mtalk/` — Invariant guard (`invariants.ts`), strip script (`strip.ts`), upstream sync (`sync-upstream.ts`)
- `mtalk/` — `upstream-skips.txt` and `HUMAN-DECISIONS.md`
- `apps/server/src/mtalk/` — mTalk-only server features (e.g. Fleet FTS5 index in separate `fleet-index.sqlite`, never adding migrations to `statev2.sqlite`)
- `packages/contracts/src/mtalk/` — mTalk-only RPC, MCP, and HTTP contracts
- `packages/client-runtime/src/mtalk/` — Shared client RPC atoms (Web, Desktop, Mobile)
- `apps/web/src/mtalk/` & `apps/mobile/src/mtalk/` — Client UI surfaces
