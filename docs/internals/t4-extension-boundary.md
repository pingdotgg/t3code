# T4 extension boundary

T4 forks `pingdotgg/t3code` and merges upstream `main` regularly via [`scripts/sync-upstream.sh`](../../scripts/sync-upstream.sh) (see [`docs/operations/t4-upstream-sync.md`](../operations/t4-upstream-sync.md)). Every T4 feature scattered across upstream core files creates a recurring merge conflict. This page sets the boundary rules that keep T4-only capabilities isolated behind single composition points.

## Server extensions

T4-only server features live in dedicated directories under `apps/server/src/` (such as `companyBrain/`, `companyChannels/`, `connectors/`, `agentBridge/`, `muse/`, `browserCredentials/`) and register their MCP toolkits and extension metadata in [`apps/server/src/t4/T4ExtensionRegistry.ts`](../../apps/server/src/t4/T4ExtensionRegistry.ts).

- **Single MCP composition point.** [`McpHttpServer.ts`](../../apps/server/src/mcp/McpHttpServer.ts) consumes `t4ExtensionRegistry.layerMcpToolkits(toolkitRegistration)` once inside `layerTools`. New T4 toolkits register in `T4ExtensionRegistry.ts` with `defineT4McpToolkit` and `defineT4Extension` rather than adding imports or layer definitions to `McpHttpServer.ts`.
- **`McpToolAccess` stays mandatory.** `T4ExtensionRegistry.ts` never imports Effect's `McpServer` (`t3code/no-raw-mcp-registration` confines raw registration to `McpHttpServer.ts`). Every T4 toolkit passes a `McpToolAccess.HandlersLayer` built with `McpToolAccess.toLayer(...)` so caller authorization, read-only client refusal, and peer-link checks cannot be bypassed.
- **No circular imports.** `McpHttpServer.ts` imports `T4ExtensionRegistry.ts` and injects `toolkitRegistration` as a callback; T4 extension modules never import `McpHttpServer.ts`.
- **Service conventions.** Extension services still follow [`02_effect-services.md`](02_effect-services.md): Effect services in their own domain folder, thin transport handlers, and explicit dependencies provided via `Layer`.

## MCP tool exposure and domain discovery

Providers running in `deferred` or `deferred-proxy` mode discover tools through `tool_search` backed by [`apps/server/src/mcp/McpToolExposure.ts`](../../apps/server/src/mcp/McpToolExposure.ts).

- **Domain-grouped activation.** Tools belong to one or more domains (`brain`, `channels`, `connectors`, `browser`, `mobile`, `workflows`, `machines`, `code`, `policy`). Agents can activate a whole domain in a single `tool_search` call by domain name, alias (e.g. `email`, `crm`, `ios`, `decision_queue`), or explicit `domain:<name>` filter (e.g. `domain:browser`, `domain:policy`).
- **Automatic T4 discovery.** `McpHttpServer.ts` passes `t4ExtensionRegistry.getToolDomainBindings()` into `McpToolExposure.make(...)`, so registering a new T4 toolkit with its domain and aliases automatically makes it discoverable to every provider without editing `McpToolExposure.ts`.
- **Context budgets.**
  - `deferred-proxy` responses remain strictly capped at 8 KB (`MAX_PROXY_SCHEMA_BYTES`) regardless of how many tools match a domain; schemas degrade gracefully to `{ name, description }` before stopping.
  - `AgentContextBudget.test.ts` measures the JSON size of every thread-visible tool in `layerTools` against `agentContextBudget.json`. Keep new T4 tool descriptions and parameter schemas concise, and update the budget intentionally only when adding approved agent-visible tools.

## Persistence and migrations

Upstream T3 owns SQLite migration IDs up to its head in [`apps/server/src/persistence/Migrations.ts`](../../apps/server/src/persistence/Migrations.ts).

- Give every T4-only migration an ID strictly above upstream's head (for example, `130_MuseBridge.ts` above upstream `129`).
- Never reuse or renumber an upstream migration ID: the migrator rejects databases whose migration name differs at a recorded ID.
- Record owned migration IDs in the extension's `metadata.migrations` entry in `T4ExtensionRegistry.ts` so upstream syncs can identify which migrations to renumber above the new upstream head.

## Web UI slots

T4-only web surfaces register through [`apps/web/src/t4/T4ExtensionSlots.ts`](../../apps/web/src/t4/T4ExtensionSlots.ts) instead of adding feature-specific branches across T3 core components.

- **Slot kinds:** `workspace-panel` (right-panel views keyed by unique `kind`), `sidebar-section` (ordered by `placement` and `order`, mounted via [`T4SidebarSlotOutlet.tsx`](../../apps/web/src/t4/T4SidebarSlotOutlet.tsx)), and `settings-tab` (keyed by unique `/settings/*` path and settings `group`).
- **Conflict hygiene:** Duplicate slot IDs, panel kinds, and settings paths fail fast at registration time. Keep T4 naming and copy inside T4-only modules; do not rebrand shared upstream UI strings (see [`docs/operations/t4-upstream-sync.md`](../operations/t4-upstream-sync.md)).

## Adding a new T4 slice

1. Implement the Effect service and `McpToolAccess`-guarded toolkit in a T4-owned directory under `apps/server/src/<feature>/` and `apps/server/src/mcp/toolkits/<feature>/`.
2. Register the extension in `apps/server/src/t4/T4ExtensionRegistry.ts` with its `domain`, `aliases`, `mcpToolkits`, and `metadata` (no `McpHttpServer.ts` or `McpToolExposure.ts` edits needed).
3. If the slice needs SQLite tables, add a migration numbered above the current head in `apps/server/src/persistence/Migrations/` and record its ID in `metadata.migrations`.
4. Register any T4-only workspace panels, sidebar sections, or settings tabs via `t4ExtensionSlots.register(...)` in `apps/web/src/t4/`.
