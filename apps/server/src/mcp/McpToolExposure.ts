import type { McpToolExposureMode } from "@t3tools/provider-core/server/mcpSession";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as McpSchema from "effect/ai/McpSchema";

export const TOOL_SEARCH = "tool_search";
export const TOOL_CALL = "tool_call";

/** What a deferring client lists before it searches. Pi's extension declares the same three. */
const DIRECT_TOOLS: ReadonlySet<string> = new Set([
  "orchestrator_capabilities",
  "delegate_task",
  "task_status",
  TOOL_SEARCH,
]);

// Listed because output requests name it: an agent with its own `tool_search` only finds listed tools.
const PROXY_DIRECT_TOOLS: ReadonlySet<string> = new Set([
  ...DIRECT_TOOLS,
  TOOL_CALL,
  "t3_submit_output",
]);

/**
 * Rarely used groups, and the large computer-use and browser groups, that a `core` listing
 * leaves to `tool_search` so it stays under 128-tool API limits. OpenCode's instructions name
 * a search word for each group.
 */
const SEARCH_ONLY_PREFIXES = [
  "computer_",
  "preview_",
  "t3_preview_",
  "device_",
  "pull_request_",
  "ci_",
  "t3_environment_",
  "t3_theme_",
  "cue_panel_",
  "t3_attachment_",
  "t3_worktree_",
  "t3_mcp_server",
  "task_",
  "agent_",
  "bot_",
  "automation_",
  "instruction_",
  "instructions_",
  "parley_",
];
const SEARCH_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "list_issues",
  "read_issue",
  "create_issue",
  "comment_on_issue",
  "set_issue_state",
  "link_issue",
  "unlink_issue",
  "list_thread_issues",
  "unlink_pull_request",
  "unlink_pull_requests",
  "list_thread_pull_requests",
  "write_pull_request_guides",
  "read_pull_request_guide",
  "schedule_task",
  "list_scheduled_tasks",
  "delete_scheduled_task",
  "run_scheduled_task_now",
  "t3_thread_handoff",
  "t3_thread_import",
  "t3_thread_search",
  "t3_thread_send_attachments",
  "t3_project_clone",
  "t3_project_delete",
  "t3_workflow_stop",
  "thread_deploy",
]);

/** Core delegation and everyday task tools that stay eager in OpenCode `core` mode despite `task_` prefix. */
const CORE_EAGER_TOOLS: ReadonlySet<string> = new Set([
  "task_cancel",
  "task_create",
  "task_get",
  "task_update",
]);

const isSearchOnly = (tool: string) =>
  !CORE_EAGER_TOOLS.has(tool) &&
  (SEARCH_ONLY_TOOLS.has(tool) || SEARCH_ONLY_PREFIXES.some((prefix) => tool.startsWith(prefix)));

/**
 * `deferred`: only the direct tools until a search (Copilot). `deferred-proxy`: fixed tool list
 * with `tool_call` proxy (Antigravity). `core`: every tool but the search-only groups (OpenCode,
 * whose models skip `tool_search` for tools they need often).
 */
export type ListingMode = McpToolExposureMode | "core";

const MAX_RESULTS = 10;
// A long session keeps the newest loaded tools only, so its listing stays under 128-tool API limits.
const MAX_LOADED = 60;
// A `core` listing adds only this many of the newest loaded search-only tools, for the same limit.
const MAX_LOADED_SEARCH_ONLY = 19;
// Antigravity caps inline MCP tool results around 10 KB; stay comfortably under it so JSON schemas never truncate.
const MAX_PROXY_SCHEMA_BYTES = 8_000;
// Threads that ended are never reported here, so keep only the newest.
const MAX_THREADS = 256;

export interface ListedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: unknown;
}

export interface ToolSearchResult {
  readonly tools: ReadonlyArray<ListedTool>;
  /** Present when more tools matched than the caps let through. */
  readonly notice?: string;
}

export interface SearchableTool extends ListedTool {
  readonly isEnabled?: (() => boolean) | undefined;
  readonly enabledWhen?: McpSchema.EnabledWhen["Service"] | undefined;
}

/** Whether the calling session may list and call a tool; runs in the `tool_search` call. */
export type ToolSearchFilter = (tool: string) => Effect.Effect<boolean>;

const searchFilters = new Set<ToolSearchFilter>();

/**
 * For a `McpServer.visibility` a feature adds: `tool_search` cannot see those, so the
 * feature registers the same check here for the lifetime of the calling scope.
 */
export const registerToolSearchFilter = (filter: ToolSearchFilter) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      searchFilters.add(filter);
    }),
    () =>
      Effect.sync(() => {
        searchFilters.delete(filter);
      }),
  );

export class McpToolExposure extends Context.Service<
  McpToolExposure,
  {
    /** Finds tools for the query and, in dynamic mode, lists them to the thread's sessions from now on. */
    readonly search: (
      threadId: string,
      query: string,
      options?: { readonly mode?: ListingMode | undefined },
    ) => Effect.Effect<ToolSearchResult>;
    readonly isListed: (threadId: string, tool: string, mode?: ListingMode) => boolean;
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
    else if (name.startsWith(term)) total += 5;
    else if (name.includes(term)) total += 3;
    else if (description.includes(term)) total += 1;
  }
  return total;
};

const startsWithTerm = (tool: Pick<SearchableTool, "name">, terms: ReadonlyArray<string>) =>
  terms.some((term) => tool.name.toLowerCase().startsWith(term));

const searchResult = (tools: ReadonlyArray<ListedTool>, matched: number): ToolSearchResult => {
  const omitted = matched - tools.length;
  if (omitted === 0) return { tools };
  return {
    tools,
    notice: `More tools matched than shown (${omitted} omitted). Search a more specific name.`,
  };
};

const searchableBy = Effect.fnUntraced(function* (tool: SearchableTool) {
  if (tool.isEnabled !== undefined) {
    if (!tool.isEnabled()) return false;
  } else if (tool.enabledWhen !== undefined) {
    const request = Option.getOrUndefined(yield* Effect.serviceOption(McpSchema.McpRequestContext));
    const enabled = tool.enabledWhen({
      protocolVersion: request?.protocolVersion ?? "",
      capabilities: request?.clientCapabilities ?? {},
      clientInfo: request?.clientInfo,
    });
    if (!enabled) return false;
  }
  for (const filter of searchFilters) {
    if (!(yield* filter(tool.name))) return false;
  }
  return true;
});

const utf8Bytes = (value: unknown): number => {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return Number.POSITIVE_INFINITY;
  }
};

/**
 * Loaded tools are kept per thread, not per MCP credential: a thread whose provider
 * restarts gets a new credential, and its model still expects the tools it used.
 */
export const make = (
  tools: () => ReadonlyArray<SearchableTool>,
  announceListChanged: () => Effect.Effect<void>,
) => {
  const loaded = new Map<string, { all: Set<string>; searchOnly: Set<string> }>();
  const load = (threadId: string, names: ReadonlyArray<string>) => {
    const listed = loaded.get(threadId)?.all ?? new Set<string>();
    for (const name of names) {
      if (DIRECT_TOOLS.has(name)) continue;
      listed.delete(name);
      listed.add(name);
    }
    for (const oldest of listed) {
      if (listed.size <= MAX_LOADED) break;
      listed.delete(oldest);
    }
    const searchOnly = [...listed].filter(isSearchOnly).slice(-MAX_LOADED_SEARCH_ONLY);
    loaded.delete(threadId);
    loaded.set(threadId, { all: listed, searchOnly: new Set(searchOnly) });
    for (const oldest of loaded.keys()) {
      if (loaded.size <= MAX_THREADS) break;
      loaded.delete(oldest);
    }
  };
  return McpToolExposure.of({
    search: Effect.fn("McpToolExposure.search")(function* (threadId, query, options) {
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
      const ranked = tools()
        .filter((tool) => tool.name !== TOOL_SEARCH && tool.name !== TOOL_CALL)
        .map((tool) => ({
          tool,
          score: score(tool, terms),
          prefixed: startsWithTerm(tool, terms),
        }))
        .filter((match) => match.score > 0)
        .sort((a, b) => b.score - a.score || Number(b.prefixed) - Number(a.prefixed));
      const matches: Array<SearchableTool> = [];
      for (const { tool } of ranked) {
        if (yield* searchableBy(tool)) matches.push(tool);
      }
      const found = matches.slice(0, MAX_RESULTS);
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
        return searchResult(results, matches.length);
      }
      if (found.length > 0) {
        load(
          threadId,
          found.map((tool) => tool.name),
        );
        yield* announceListChanged();
      }
      return searchResult(
        found.map(({ name, description }) => ({ name, description })),
        matches.length,
      );
    }),
    isListed: (threadId, tool, mode = "deferred") => {
      if (mode === "deferred-proxy") return PROXY_DIRECT_TOOLS.has(tool);
      if (tool === TOOL_CALL) return false;
      if (DIRECT_TOOLS.has(tool)) return true;
      const thread = loaded.get(threadId);
      if (mode === "deferred") return thread?.all.has(tool) === true;
      return !isSearchOnly(tool) || thread?.searchOnly.has(tool) === true;
    },
  });
};
