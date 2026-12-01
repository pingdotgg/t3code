import type { McpToolExposureMode } from "@t3tools/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export const TOOL_SEARCH = "tool_search";
export const TOOL_CALL = "tool_call";

/** What a deferring client lists before it searches. Pi's extension declares the same three. */
const DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  TOOL_SEARCH,
]);

const PROXY_DIRECT_TOOLS: ReadonlySet<string> = new Set([...DIRECT_TOOLS, TOOL_CALL]);

const MAX_RESULTS = 10;
// Antigravity caps inline MCP tool results around 10 KB; stay comfortably under it so JSON schemas never truncate.
const MAX_PROXY_SCHEMA_BYTES = 8_000;
// Sessions that ended are never reported here, so keep only the newest.
const MAX_SESSIONS = 256;

/**
 * Tools for a job few threads do. `tool_search` with the pack's name loads all of
 * them, and they stay outside the gated tool budget (AgentContextBudget.test.ts).
 */
export const PACKS = {
  customization: "restyle T3 Code itself",
} as const;

export type PackName = keyof typeof PACKS;

/** Tool annotation that puts a tool in a pack. */
export class Pack extends Context.Service<Pack, PackName>()("t3/mcp/McpToolExposure/Pack") {}

export interface ListedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: unknown;
}

export interface SearchableTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly isEnabled?: () => boolean;
  readonly pack?: PackName | undefined;
}

export interface ToolSearchCaller {
  readonly providerSessionId: string;
  readonly providerInstanceId: string;
}

export class McpToolExposure extends Context.Service<
  McpToolExposure,
  {
    /** Finds tools for the query and, in dynamic mode, lists them to the session from now on. */
    readonly search: (
      caller: ToolSearchCaller,
      query: string,
      options?: { readonly mode?: McpToolExposureMode | undefined },
    ) => Effect.Effect<ReadonlyArray<ListedTool>>;
    readonly isListed: (
      providerSessionId: string,
      tool: string,
      mode?: McpToolExposureMode,
    ) => boolean;
    /** True once, when the session lists tools for the first time after a search loaded some. */
    readonly relisted: (providerSessionId: string) => boolean;
  }
>()("t3/mcp/McpToolExposure") {}

const score = (
  tool: Pick<SearchableTool, "name" | "description">,
  terms: ReadonlyArray<string>,
) => {
  const name = tool.name.toLowerCase();
  const description = tool.description.toLowerCase();
  let total = 0;
  for (const term of terms) {
    if (term === name) total += 100;
    else if (name.includes(term)) total += 3;
    else if (description.includes(term)) total += 1;
  }
  return total;
};

const utf8Bytes = (value: unknown): number => {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

export const make = (
  tools: () => ReadonlyArray<SearchableTool>,
  announceListChanged: () => Effect.Effect<void>,
) => {
  const loaded = new Map<string, Set<string>>();
  const load = (providerSessionId: string, names: ReadonlyArray<string>) => {
    const listed = loaded.get(providerSessionId) ?? new Set<string>();
    loaded.delete(providerSessionId);
    loaded.set(providerSessionId, listed);
    for (const name of names) listed.add(name);
    for (const oldest of loaded.keys()) {
      if (loaded.size <= MAX_SESSIONS) break;
      loaded.delete(oldest);
      awaitingRelist.delete(oldest);
      relisters.delete(oldest);
    }
  };
  // Sessions whose last search loaded tools and that have not listed tools since.
  const awaitingRelist = new Set<string>();
  // A harness that lists lazily can search twice before it lists, so only warn about
  // sessions that have never listed after a search.
  const relisters = new Set<string>();
  return McpToolExposure.of({
    search: Effect.fn("McpToolExposure.search")(function* (caller, query, options) {
      const { providerSessionId } = caller;
      const terms = query
        .toLowerCase()
        .split(/[^a-z0-9_]+/u)
        .filter(Boolean);
      if (
        options?.mode === "deferred-proxy" &&
        terms.some((term) => term === "remind" || term === "reminder" || term === "reminders")
      ) {
        terms.push("schedule_task");
      }
      const candidates = tools().filter(
        (tool) =>
          tool.name !== TOOL_SEARCH &&
          tool.name !== TOOL_CALL &&
          (tool.isEnabled === undefined || tool.isEnabled()),
      );
      const inNamedPack = (tool: SearchableTool) =>
        tool.pack !== undefined && terms.includes(tool.pack);
      const found = [
        ...candidates.filter(inNamedPack),
        ...candidates
          .filter((tool) => !inNamedPack(tool))
          .map((tool) => ({ tool, score: score(tool, terms) }))
          .filter((match) => match.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, MAX_RESULTS)
          .map((match) => match.tool),
      ];
      if (options?.mode === "deferred-proxy") {
        const results: Array<ListedTool> = [];
        for (const tool of found) {
          const withSchema: ListedTool = {
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
          };
          if (utf8Bytes({ tools: [...results, withSchema] }) <= MAX_PROXY_SCHEMA_BYTES) {
            results.push(withSchema);
            continue;
          }
          const compact: ListedTool = { name: tool.name, description: tool.description };
          if (utf8Bytes({ tools: [...results, compact] }) <= MAX_PROXY_SCHEMA_BYTES) {
            results.push(compact);
            continue;
          }
          if (results.length === 0) {
            results.push({
              name: tool.name,
              description: `${tool.description.slice(0, 200)} (Truncated: exceeds response budget.)`,
            });
          }
          break;
        }
        return results;
      }
      if (awaitingRelist.has(providerSessionId) && !relisters.has(providerSessionId)) {
        // The harness ignored list_changed, so its model cannot see what the search loads.
        yield* Effect.logWarning("mcp.tool-search.not-relisted", caller);
      }
      if (found.length > 0) {
        load(
          providerSessionId,
          found.map((tool) => tool.name),
        );
        awaitingRelist.add(providerSessionId);
        yield* announceListChanged();
      }
      return found.map(({ name, description }) => ({ name, description }));
    }),
    isListed: (providerSessionId, tool, mode = "deferred") =>
      mode === "deferred-proxy"
        ? PROXY_DIRECT_TOOLS.has(tool)
        : DIRECT_TOOLS.has(tool) || loaded.get(providerSessionId)?.has(tool) === true,
    relisted: (providerSessionId) => {
      if (!awaitingRelist.delete(providerSessionId)) return false;
      relisters.add(providerSessionId);
      return true;
    },
  });
};
