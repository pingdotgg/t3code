# mTalk Project Docs

This directory holds mTalk-specific workstream docs—separate from upstream's `docs/internals/`, `docs/operations/`, and `docs/user/` so upstream merges stay conflict-free.

For overall fork goals, invariants, and commands, see the root [README.md](../../README.md).

## Workstreams

Each initiative gets its own folder (`docs/mtalk/<workstream>/`) capturing the problem, paths considered, the decision we landed on, and what was built.

| Workstream                                           | Status  | Summary                                                                                                                                                                                                      |
| ---------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [remote-environments](remote-environments/README.md) | Shipped | Zero-server mixed-network remote access via per-Mac Cloudflare Tunnels (`cloudflared`), local-first + Private GitHub Config Repo (`<user>/mtalk-config`) sync, and multi-route LAN/Tailscale/HTTPS failover. |

### Recommended Workstream Layout

For a workstream folder `docs/mtalk/<workstream>/README.md` (or split files if a workstream grows):

1. **Problem & Goal** — What friction we're solving and what "good" looks like.
2. **Options Considered** — Every concrete path evaluated (e.g. Tailscale, SSH, LAN, etc.), with trade-offs and constraints.
3. **Decision** — The path we landed on and why.
4. **Implementation** — What was built, key files/entry points, and any follow-ups.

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
