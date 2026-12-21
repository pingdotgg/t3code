import {
  AgentToolsListError,
  type McpStartupFailure,
  type ThreadId,
  type ThreadMcpCatalogEntry,
  type ThreadMcpInsights,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { catalogEntry, parseMcpName } from "./McpFootprint.ts";
import { listAgentTools } from "./resolveAgentTools.ts";

interface CallRow {
  readonly id: string;
  readonly server: string | null;
  readonly tool: string | null;
  readonly name: string | null;
  readonly failed: number;
  readonly inputBytes: number;
  readonly outputBytes: number;
}

const activity = () => ({ calls: 0, errors: 0, inputBytes: 0, outputBytes: 0, estimatedTokens: 0 });

function addCall(total: ReturnType<typeof activity>, row: CallRow) {
  total.calls++;
  total.errors += row.failed;
  total.inputBytes += row.inputBytes;
  total.outputBytes += row.outputBytes;
  total.estimatedTokens = Math.ceil((total.inputBytes + total.outputBytes) / 4);
}

export function summarizeMcp(
  configured: readonly { readonly name: string; readonly enabled: boolean }[],
  failures: readonly Pick<McpStartupFailure, "name" | "signIn">[],
  catalog: readonly ThreadMcpCatalogEntry[],
  rows: readonly CallRow[],
): ThreadMcpInsights["servers"] {
  const settings = new Map(configured.map(({ name, enabled }) => [name, enabled]));
  const entries = new Map<string, ThreadMcpCatalogEntry>();
  for (const { name } of configured) entries.set(name, catalogEntry(name, "unknown", undefined));
  for (const { name, signIn } of failures) {
    entries.set(name, catalogEntry(name, signIn ? "authenticationRequired" : "failed", undefined));
  }
  for (const server of catalog) entries.set(server.name, server);
  const known = [...entries.keys()];
  const totals = new Map<string, ReturnType<typeof activity>>();
  const tools = new Map<string, Map<string, ReturnType<typeof activity>>>();
  const seen = new Set<string>();
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    const call =
      row.server && row.tool
        ? { server: row.server, tool: row.tool }
        : parseMcpName(row.name ?? "", known);
    if (!call) continue;
    const { server, tool } = call;
    if (!entries.has(server)) entries.set(server, catalogEntry(server, "unknown", undefined));
    const total = totals.get(server) ?? activity();
    const byTool = tools.get(server) ?? new Map<string, ReturnType<typeof activity>>();
    const counts = byTool.get(tool) ?? activity();
    addCall(counts, row);
    addCall(total, row);
    totals.set(server, total);
    byTool.set(tool, counts);
    tools.set(server, byTool);
  }
  return Array.from(entries.values(), (entry) => ({
    ...entry,
    enabled: settings.get(entry.name) ?? null,
    ...(totals.get(entry.name) ?? activity()),
    tools: Array.from(tools.get(entry.name) ?? [], ([name, counts]) => ({ name, ...counts })).sort(
      (a, b) => b.calls - a.calls || a.name.localeCompare(b.name),
    ),
  })).sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name));
}

export const makeCallReader = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return Effect.fn("ThreadMcpInsights.readCalls")(function* (threadId: ThreadId) {
    // The projection upserts each ID. Measure legacy JSON in SQLite so large results never enter JS.
    return yield* sql<CallRow>`
      SELECT turn_item_id AS id,
        json_extract(payload_json, '$.mcp.server') AS server,
        json_extract(payload_json, '$.mcp.tool') AS tool,
        json_extract(payload_json, '$.toolName') AS name,
        coalesce(json_extract(payload_json, '$.mcp.isError'), status = 'failed') AS failed,
        coalesce(json_extract(payload_json, '$.mcp.inputBytes'),
          length(CAST(json_extract(payload_json, '$.input') AS BLOB)), 0) AS inputBytes,
        coalesce(json_extract(payload_json, '$.mcp.outputBytes'),
          length(CAST(json_extract(payload_json, '$.output') AS BLOB)), 0) AS outputBytes
      FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId} AND type = 'dynamic_tool'
        AND json_type(payload_json, '$.mcp') IS NOT 'null'
    `;
  });
});

export const make = Effect.gen(function* () {
  const readCalls = yield* makeCallReader;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;

  return Effect.fn("ThreadMcpInsights.read")(
    function* ({ threadId }: { threadId: ThreadId }) {
      const { thread, providerThreads } = yield* threads.getThreadRecords(threadId, [
        "providerThreads",
      ]);
      const current = yield* settings.getSettings;
      const configured = listAgentTools({
        settings: current,
        projectId: thread.projectId,
        overrides: thread.toolOverrides,
        providers: [],
      }).mcpServers;
      const active = providerThreads.find(
        (provider) => provider.id === thread.activeProviderThreadId,
      );
      const instanceId = active?.providerInstanceId ?? thread.providerInstanceId;
      const failures = (yield* mcpSessions.startupFailures).filter(
        (failure) =>
          failure.instanceId === instanceId &&
          (failure.projectId === null || failure.projectId === thread.projectId) &&
          (!failure.signIn || failure.signIn.threadId === threadId),
      );
      const runtime = active?.providerSessionId
        ? Option.getOrUndefined(yield* sessions.get(active.providerSessionId))
        : undefined;
      const live =
        active && runtime?.mcpCatalog
          ? yield* runtime.mcpCatalog(active).pipe(
              Effect.map((catalog) => ({ discovery: "live" as const, catalog })),
              Effect.orElseSucceed(() => ({ discovery: "failed" as const, catalog: [] })),
              Effect.timeoutOrElse({
                duration: "10 seconds",
                orElse: () => Effect.succeed({ discovery: "timeout" as const, catalog: [] }),
              }),
            )
          : { discovery: runtime ? ("unsupported" as const) : ("offline" as const), catalog: [] };
      const rows = yield* readCalls(threadId);
      return {
        checkedAt: yield* Clock.currentTimeMillis,
        discovery: live.discovery,
        servers: summarizeMcp(configured, failures, live.catalog, rows).map((server) =>
          server.enabled === null && current.disabledAgentMcpServers.includes(server.name)
            ? { ...server, enabled: false }
            : server,
        ),
      } satisfies ThreadMcpInsights;
    },
    Effect.mapError(
      () =>
        // oxlint-disable-next-line t3code/require-error-cause -- underlying errors can contain private provider configuration
        new AgentToolsListError({ message: "Could not read MCP activity for this thread." }),
    ),
  );
});
