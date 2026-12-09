# Plana Fork

Plana runs T3 Code as a hosted product. Keep upstream merges cheap and the fork idiomatic by following these rules.

## Fork architecture: thin seams, isolated modules

1. **Reuse upstream first.** Build on upstream primitives (managed policy, settings locks, MCP app frame, relay, `vp`, `client-runtime`) instead of parallel implementations.
2. **Extend upstream directly for missing capabilities.** When upstream lacks a hook, flag, or seam, add a clean, idiomatic extension directly in the fork rather than layering wrapper scripts or monkey-patches around it.
3. **Isolate Plana product code.** Put Plana-specific UI, domain logic, and infrastructure in fork-owned paths (`apps/web/src/plana/`, `packages/sandbox-core/`, `packages/shared/src/plana*`, `infra/plana/`, `infra/executor/`) and wire them into upstream through the smallest possible seam. Files that exist only in the fork never conflict on sync.
4. **No polling, retries, or timers in React components—put lifecycle orchestration in `packages/client-runtime`.**
5. **A `t3code/no-unreasoned-state-sync` disable in fork code without a named runtime owner service is a smell.**

## Platform-native & single source of truth

- **Use dependencies natively.** Reach for built-in capabilities of Effect, Alchemy (`@alchemy.run/*`), Infisical, Daytona, and Cloudflare before writing custom glue or scripts.
- **Keep one source of truth.** Derive state, config, and secrets from their authoritative owner (Infisical for env/secrets, managed policy for org UI/settings, relay/Daytona for sandbox identity) rather than shadow files or hand-synced copies.

## Fork invariants & upstream sync

- Read [.grafts/plana/graft.md](.grafts/plana/graft.md) for fork invariants, proof tests, anchor map, and upstream sync rules.
- Read [docs/operations/07_plana-mcp-apps.md](docs/operations/07_plana-mcp-apps.md) for the cross-repo contract when authoring Executor MCP apps (sidebar `list_items`, in-place `ui/notifications/tool-result` updates, and `McpServer.event` live refresh).
- Mobile (`apps/mobile`) is out of scope unless shared contract/runtime changes require updates.
- Before finishing fork changes, verify affected invariants in `.grafts/plana/graft.md` and run `vp run check:changed`.
