# T4 extension boundary

T4 forks `pingdotgg/t3code` and merges upstream `main` regularly via [`scripts/sync-upstream.sh`](../../scripts/sync-upstream.sh) (see [`docs/operations/t4-upstream-sync.md`](../operations/t4-upstream-sync.md)). Every T4 feature scattered across upstream core files creates a recurring merge conflict. This page sets the boundary rules that keep T4-only capabilities isolated behind single composition points.

## Server extensions

T4-only server features live in dedicated directories under `apps/server/src/` (such as `companyBrain/`, `companyChannels/`, `connectors/`, `agentBridge/`, `muse/`, `browserCredentials/`) and register their MCP toolkits and extension metadata in [`apps/server/src/t4/T4ExtensionRegistry.ts`](../../apps/server/src/t4/T4ExtensionRegistry.ts).

- **Single MCP composition point.** [`McpHttpServer.ts`](../../apps/server/src/mcp/McpHttpServer.ts) consumes `t4ExtensionRegistry.layerMcpToolkits(toolkitRegistration)` once inside `layerTools`. New T4 toolkits register in `T4ExtensionRegistry.ts` with `defineT4McpToolkit` and `defineT4Extension` rather than adding imports or layer definitions to `McpHttpServer.ts`.
- **`McpToolAccess` stays mandatory.** `T4ExtensionRegistry.ts` never imports Effect's `McpServer` (`t3code/no-raw-mcp-registration` confines raw registration to `McpHttpServer.ts`). Every T4 toolkit passes a `McpToolAccess.HandlersLayer` built with `McpToolAccess.toLayer(...)` so caller authorization, read-only client refusal, and peer-link checks cannot be bypassed.
- **No circular imports.** `McpHttpServer.ts` imports `T4ExtensionRegistry.ts` and injects `toolkitRegistration` as a callback; T4 extension modules never import `McpHttpServer.ts`.
- **Thin hooks in shared files.** Upstream rewrites `ws.ts`, `server.ts` and `RuntimePolicy.ts` often, so each holds one or two calls into `apps/server/src/t4/`. T4's WebSocket calls and their handlers live in [`T4WsRpc.ts`](../../apps/server/src/t4/T4WsRpc.ts), its routes and services in [`T4ServerLayers.ts`](../../apps/server/src/t4/T4ServerLayers.ts), and what an agent is told about company work in [`threadTaskContext.ts`](../../apps/server/src/t4/threadTaskContext.ts).
- **Teammate checks do not merge themselves.** A handler that changes a thread, or runs work as the owner, must call [`companyMemberFence.ts`](../../apps/server/src/t4/companyMemberFence.ts). A dropped check still compiles, so after each sync compare every guarded call with the previous release, and guard new upstream calls that take a `threadId`.
- **Nor does the audience view.** [`presentation.worker.ts`](../../apps/web/src/components/files/office/presentation.worker.ts) leaves speaker notes and hidden slides out for people who open a share link. If a sync drops `audience` from T3's deck viewer, everything still compiles and those people see both.
- **Only an answer given in T4 lets a connector reach other people.** [`ConnectorGuard`](../../apps/server/src/t4/connectors/ConnectorGuard.ts) does not take an agent client's word for it, since some accept by themselves in full access. Where T4 does not show the request itself, it holds the call and makes it once the owner approves. A new Google tool asks unless `googleToolReachesOthers` says only the owner sees its work, and everything it does must be in the text of `describeConnectorAction`, which is all the owner approves.
- **Service conventions.** Extension services still follow [`02_effect-services.md`](02_effect-services.md): Effect services in their own domain folder, thin transport handlers, and explicit dependencies provided via `Layer`.

## MCP tool exposure and domain discovery

Providers running in `deferred` or `deferred-proxy` mode discover tools through `tool_search` backed by [`apps/server/src/mcp/McpToolExposure.ts`](../../apps/server/src/mcp/McpToolExposure.ts).

- **Domain-grouped activation.** Tools belong to one or more domains (`brain`, `channels`, `connectors`, `artifacts`, `browser`, `mobile`, `workflows`, `machines`, `code`, `policy`). Agents can activate a whole domain in a single `tool_search` call by domain name, alias (e.g. `email`, `crm`, `ios`, `decision_queue`), or explicit `domain:<name>` filter (e.g. `domain:browser`, `domain:policy`).
- **Automatic T4 discovery.** `McpHttpServer.ts` passes `t4ExtensionRegistry.getToolDomainBindings()` into `McpToolExposure.make(...)`, so registering a new T4 toolkit with its domain and aliases automatically makes it discoverable to every provider without editing `McpToolExposure.ts`.
- **Context budgets.**
  - `deferred-proxy` responses remain strictly capped at 8 KB (`MAX_PROXY_SCHEMA_BYTES`) regardless of how many tools match a domain; schemas degrade gracefully to `{ name, description }` before stopping.
  - `AgentContextBudget.test.ts` measures the JSON size of every thread-visible tool in `layerTools` against `agentContextBudget.json`. Keep new T4 tool descriptions and parameter schemas concise, and update the budget intentionally only when adding approved agent-visible tools.

## Persistence and migrations

Upstream owns the `effect_sql_migrations` ledger and can take the next ID at any time. T4 keeps its own ledger, `t4_sql_migrations`, in [`T4Migrations.ts`](../../apps/server/src/persistence/T4Migrations.ts).

- Add T4 schema changes there, never to `Migrations.ts`, and record their IDs in the extension's `metadata.migrations`.
- The two histories move independently. Startup must migrate when either one is behind, so a T3 database that is already current still gets T4's tables.
- T4 columns live on upstream tables. After a sync, check that no new upstream migration rebuilds `projection_projects`, which would drop them.

## Web UI slots

T4-only web surfaces register through [`apps/web/src/t4/T4ExtensionSlots.ts`](../../apps/web/src/t4/T4ExtensionSlots.ts) instead of adding feature-specific branches across T3 core components.

- **Slot kinds:** `workspace-panel` (right-panel views keyed by unique `kind`), `sidebar-section` (ordered by `placement` and `order`, mounted via [`T4SidebarSlotOutlet.tsx`](../../apps/web/src/t4/T4SidebarSlotOutlet.tsx)), and `settings-tab` (keyed by unique `/settings/*` path and settings `group`).
- **Conflict hygiene:** Duplicate slot IDs, panel kinds, and settings paths fail fast at registration time. Keep T4 naming and copy inside T4-only modules; do not rebrand shared upstream UI strings (see [`docs/operations/t4-upstream-sync.md`](../operations/t4-upstream-sync.md)).

## Adding a new T4 slice

1. Implement the Effect service and `McpToolAccess`-guarded toolkit in a T4-owned directory under `apps/server/src/<feature>/` and `apps/server/src/mcp/toolkits/<feature>/`.
2. Register the extension in `apps/server/src/t4/T4ExtensionRegistry.ts` with its `domain`, `aliases`, `mcpToolkits`, and `metadata` (no `McpHttpServer.ts` or `McpToolExposure.ts` edits needed).
3. If the slice needs SQLite tables, add a migration to `apps/server/src/persistence/T4Migrations/` and record its ID in `metadata.migrations`.
4. Register any T4-only workspace panels, sidebar sections, or settings tabs via `t4ExtensionSlots.register(...)` in `apps/web/src/t4/`.
