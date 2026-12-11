import type { McpToolExposureMode } from "@t3tools/provider-core/server/mcpSession";
import { formatExternalMcpToolName } from "@t3tools/shared/t3McpToolPresentation";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import type { McpThreadInvocationScope } from "./McpInvocationContext.ts";
import { canProxyExternalMcp, type UserMcpDiscovery } from "./UserMcpProxy.ts";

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
const MAX_INSTRUCTIONS_CHARS = 400;
const MAX_NOTE_CHARS = 240;
const MAX_NOTES = 8;

export interface ListedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema?: unknown;
}

export interface ToolSearchResult {
  readonly tools: ReadonlyArray<ListedTool>;
  /** How to use the servers the listed `<server>/<tool>` tools belong to, where they say. */
  readonly servers?: ReadonlyArray<{ readonly name: string; readonly instructions: string }>;
  /** The user's servers that could not be searched, and what would fix each. */
  readonly notes?: ReadonlyArray<string>;
}

export interface SearchableTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly isEnabled?: () => boolean;
}

export class McpToolExposure extends Context.Service<
  McpToolExposure,
  {
    /**
     * Finds tools for the query. A `deferred` session lists them from now on; a `deferred-proxy`
     * session gets their schemas, with the tools of its own MCP servers among them.
     */
    readonly search: (
      scope: McpThreadInvocationScope,
      query: string,
    ) => Effect.Effect<ToolSearchResult>;
    readonly isListed: (
      providerSessionId: string,
      tool: string,
      mode?: McpToolExposureMode,
    ) => boolean;
  }
>()("t3/mcp/McpToolExposure") {}

interface Candidate {
  readonly name: string;
  readonly bareName: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly server?: { readonly name: string; readonly instructions: string | undefined };
}

const tokenizeQuery = (
  query: string,
  knownServers: ReadonlySet<string>,
  proxy: boolean,
): ReadonlyArray<string> => {
  const trimmed = query.trim().toLowerCase();
  if (trimmed.length === 0) return [];
  const terms: Array<string> = [];
  for (const token of trimmed.split(/[\s,;:()]+/u).filter(Boolean)) {
    if (knownServers.has(token)) {
      terms.push(token);
      continue;
    }
    const slash = token.indexOf("/");
    if (slash > 0 && slash < token.length - 1) {
      const server = token.slice(0, slash);
      const rest = token.slice(slash + 1);
      if (knownServers.has(server)) {
        terms.push(server);
        terms.push(...rest.split(/[^a-z0-9_]+/u).filter(Boolean));
        continue;
      }
    }
    terms.push(...token.split(/[^a-z0-9_]+/u).filter(Boolean));
  }
  if (
    proxy &&
    terms.some((term) => term === "remind" || term === "reminder" || term === "reminders")
  ) {
    terms.push("schedule_task");
  }
  return terms;
};

const score = (tool: Candidate, terms: ReadonlyArray<string>, query: string) => {
  const fullName = tool.name.toLowerCase();
  const name = tool.bareName.toLowerCase();
  const description = tool.description.toLowerCase();
  const server = tool.server?.name.toLowerCase();
  const instructions = tool.server?.instructions?.toLowerCase();
  let total = 0;
  if (query.length > 0) {
    if (query === fullName) total += 200;
    else if (query === name) total += 100;
    else if (server !== undefined && query === server) total += 50;
  }
  for (const term of terms) {
    if (term === fullName || term === name) total += 100;
    else if (server !== undefined && term === server) total += 25;
    else if (name.includes(term)) total += 3;
    else if (server?.includes(term) === true) total += 2;
    else if (description.includes(term)) total += 1;
    else if (instructions?.includes(term) === true) total += 0.5;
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

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

const withinProxyBudget = (
  found: ReadonlyArray<Candidate>,
  unavailable: ReadonlyArray<string>,
): ToolSearchResult => {
  const notes = [
    ...unavailable.slice(0, MAX_NOTES).map((note) => clip(note, MAX_NOTE_CHARS)),
    ...(unavailable.length > MAX_NOTES
      ? [`${unavailable.length - MAX_NOTES} more MCP servers are unavailable.`]
      : []),
  ];
  const tools: Array<ListedTool> = [];
  const servers: Array<{ name: string; instructions: string }> = [];
  const result = (): ToolSearchResult => ({
    tools,
    ...(servers.length === 0 ? {} : { servers }),
    ...(notes.length === 0 ? {} : { notes }),
  });
  const fits = <A>(list: Array<A>, entry: A) => {
    list.push(entry);
    if (utf8Bytes(result()) <= MAX_PROXY_SCHEMA_BYTES) return true;
    list.pop();
    return false;
  };
  const addServerInstructions = (tool: Candidate) => {
    const server = tool.server;
    const instructions = server?.instructions?.trim() ?? "";
    if (
      server === undefined ||
      instructions.length === 0 ||
      servers.some((listed) => listed.name === server.name)
    ) {
      return;
    }
    fits(servers, { name: server.name, instructions: clip(instructions, MAX_INSTRUCTIONS_CHARS) });
  };
  for (const tool of found) {
    const compact = { name: tool.name, description: tool.description };
    if (fits(tools, { ...compact, inputSchema: tool.inputSchema }) || fits(tools, compact)) {
      addServerInstructions(tool);
      continue;
    }
    if (tools.length === 0) {
      tools.push({
        name: tool.name,
        description: `${tool.description.slice(0, 200)} (Truncated: exceeds response budget.)`,
      });
      addServerInstructions(tool);
    }
    break;
  }
  return result();
};

const NO_USER_SERVERS: UserMcpDiscovery = { servers: [], notes: [] };

export const make = (
  tools: () => ReadonlyArray<SearchableTool>,
  announceListChanged: () => Effect.Effect<void>,
  discoverUserTools: (scope: McpThreadInvocationScope) => Effect.Effect<UserMcpDiscovery> = () =>
    Effect.succeed(NO_USER_SERVERS),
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
    }
  };
  return McpToolExposure.of({
    search: Effect.fn("McpToolExposure.search")(function* (scope, query) {
      const proxy = scope.toolExposure === "deferred-proxy";
      const exact = query.trim().toLowerCase();
      const builtinTools = tools().filter(
        (tool) =>
          tool.name !== TOOL_SEARCH &&
          tool.name !== TOOL_CALL &&
          (tool.isEnabled === undefined || tool.isEnabled()),
      );
      const exactBuiltin =
        exact.length > 0 && builtinTools.some((tool) => tool.name.toLowerCase() === exact);
      const user =
        canProxyExternalMcp(scope) && !exactBuiltin
          ? yield* discoverUserTools(scope)
          : NO_USER_SERVERS;
      const knownServers = new Set(user.servers.map((entry) => entry.server.toLowerCase()));
      const terms = tokenizeQuery(query, knownServers, proxy);
      const candidates: ReadonlyArray<Candidate> = [
        ...builtinTools.map((tool) => ({
          name: tool.name,
          bareName: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
        ...user.servers.flatMap(({ server, instructions, tools: listed }) =>
          listed.map((tool) => ({
            name: formatExternalMcpToolName(server, tool.name),
            bareName: tool.name,
            description: tool.description ?? "",
            inputSchema: tool.inputSchema,
            server: { name: server, instructions },
          })),
        ),
      ];
      const found = candidates
        .map((tool) => ({ tool, score: score(tool, terms, exact) }))
        .filter((match) => match.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, MAX_RESULTS)
        .map((match) => match.tool);
      if (proxy) return withinProxyBudget(found, user.notes);
      if (found.length > 0) {
        load(
          scope.thread.providerSessionId,
          found.map((tool) => tool.name),
        );
        yield* announceListChanged();
      }
      return { tools: found.map(({ name, description }) => ({ name, description })) };
    }),
    isListed: (providerSessionId, tool, mode = "deferred") =>
      mode === "deferred-proxy"
        ? PROXY_DIRECT_TOOLS.has(tool)
        : DIRECT_TOOLS.has(tool) || loaded.get(providerSessionId)?.has(tool) === true,
  });
};
