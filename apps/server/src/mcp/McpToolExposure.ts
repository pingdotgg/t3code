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
// Domain queries can activate a full domain (e.g. 14 browser tools) in one search; deferred-proxy still enforces MAX_PROXY_SCHEMA_BYTES.
const MAX_DOMAIN_RESULTS = 20;
// Antigravity caps inline MCP tool results around 10 KB; stay comfortably under it so JSON schemas never truncate.
const MAX_PROXY_SCHEMA_BYTES = 8_000;
// Sessions that ended are never reported here, so keep only the newest.
const MAX_SESSIONS = 256;

const MCP_TOOL_DOMAINS = [
  "brain",
  "channels",
  "connectors",
  "browser",
  "mobile",
  "workflows",
  "machines",
  "code",
  "policy",
  "artifacts",
] as const;

export type McpToolDomain = (typeof MCP_TOOL_DOMAINS)[number];

const MCP_TOOL_DOMAIN_SET: ReadonlySet<string> = new Set(MCP_TOOL_DOMAINS);

interface DomainDefinition {
  readonly domain: McpToolDomain;
  readonly aliases: ReadonlyArray<string>;
  readonly toolNames?: ReadonlyArray<string>;
  readonly toolPrefixes?: ReadonlyArray<string>;
  readonly toolSuffixes?: ReadonlyArray<string>;
}

const DOMAIN_DEFINITIONS: ReadonlyArray<DomainDefinition> = [
  {
    domain: "brain",
    aliases: [
      "brain",
      "company",
      "company_brain",
      "memory",
      "knowledge",
      "records",
      "crm",
      "contacts",
      "people",
      "deals",
      "notes",
      "team",
      "teammate",
      "teammates",
      "bot",
      "bots",
      "employee",
      "employees",
    ],
    toolNames: ["t3_team_activity", "t3_bot_message"],
    toolPrefixes: ["t3_brain_", "t4_brain_"],
  },
  {
    domain: "channels",
    aliases: [
      "channels",
      "channel",
      "email",
      "mail",
      "inbox",
      "outbox",
      "draft",
      "drafts",
      "social",
      "comms",
      "communications",
      "bridge",
      "agent_bridge",
    ],
    toolNames: ["send_to_user"],
    toolPrefixes: ["t3_company_", "t3_bridge_", "t4_channel_"],
  },
  {
    domain: "connectors",
    aliases: [
      "connectors",
      "connector",
      "integrations",
      "integration",
      "external",
      "saas",
      "third_party",
      "linear",
      "notion",
      "stripe",
      "google",
      "gmail",
      "calendar",
      "drive",
      "slack",
    ],
    toolNames: ["t3_mcp_servers_read", "t3_mcp_server_update"],
    toolPrefixes: ["t3_connector", "t4_connector"],
  },
  {
    domain: "browser",
    aliases: [
      "browser",
      "preview",
      "web",
      "webpage",
      "website",
      "websites",
      "page",
      "tab",
      "tabs",
      "dom",
      "screenshot",
      "recording",
      "playwright",
      "chrome",
      "site",
      "login",
      "recipe",
      "recipes",
    ],
    toolPrefixes: ["preview_", "t3_preview_", "t4_website_", "t3_website_", "website_"],
  },
  {
    domain: "mobile",
    aliases: [
      "mobile",
      "device",
      "devices",
      "simulator",
      "emulator",
      "ios",
      "android",
      "phone",
      "iphone",
    ],
    toolPrefixes: ["device_", "t4_mobile_"],
  },
  {
    domain: "workflows",
    aliases: [
      "workflows",
      "workflow",
      "schedule",
      "scheduled",
      "schedules",
      "cron",
      "timer",
      "timers",
      "remind",
      "reminder",
      "reminders",
      "routine",
      "routines",
      "automation",
    ],
    toolNames: [
      "schedule_task",
      "list_scheduled_tasks",
      "delete_scheduled_task",
      "run_scheduled_task_now",
      "t3_background_wait",
    ],
    toolPrefixes: ["t3_workflow", "t4_workflow"],
  },
  {
    domain: "machines",
    aliases: [
      "machines",
      "machine",
      "environment",
      "environments",
      "peer",
      "peers",
      "remote",
      "vps",
      "host",
      "hosts",
      "linked",
      "handoff",
    ],
    toolNames: ["t3_thread_handoff", "t3_team_activity"],
    toolPrefixes: ["t3_environment_", "t4_machine_"],
  },
  {
    domain: "code",
    aliases: [
      "code",
      "git",
      "pr",
      "prs",
      "pull_request",
      "pull_requests",
      "ci",
      "issue",
      "issues",
      "worktree",
      "worktrees",
      "repo",
      "repository",
      "project",
      "projects",
      "diff",
      "review",
    ],
    toolNames: ["list_issues", "read_issue", "create_issue", "comment_on_issue", "set_issue_state"],
    toolPrefixes: ["t3_worktree_", "t3_project_", "pull_request_", "ci_"],
    toolSuffixes: [
      "_pull_request",
      "_pull_requests",
      "_pull_request_guide",
      "_pull_request_guides",
      "_issue",
      "_issues",
    ],
  },
  {
    domain: "policy",
    aliases: [
      "policy",
      "policies",
      "approval",
      "approvals",
      "decision",
      "decisions",
      "queue",
      "guard",
      "guardrail",
      "guardrails",
      "permission",
      "permissions",
      "secret",
      "secrets",
      "credential",
      "credentials",
      "audit",
      "needs_you",
    ],
    toolNames: ["request_secret", "t3_pending_request", "t3_bridge_request_approval"],
    toolPrefixes: [
      "t4_policy_",
      "t3_policy_",
      "policy_",
      "t4_decision_",
      "t3_decision_",
      "decision_",
    ],
  },
];

export interface ToolDomainBinding {
  readonly toolName: string;
  readonly domains: ReadonlyArray<McpToolDomain>;
  readonly aliases?: ReadonlyArray<string>;
}

export interface MakeMcpToolExposureOptions {
  readonly domainBindings?: ReadonlyArray<ToolDomainBinding>;
}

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

export interface SearchableTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly isEnabled?: () => boolean;
  readonly domains?: ReadonlyArray<McpToolDomain>;
  readonly aliases?: ReadonlyArray<string>;
}

export class McpToolExposure extends Context.Service<
  McpToolExposure,
  {
    /** Finds tools for the query and, in dynamic mode, lists them to the session from now on. */
    readonly search: (
      providerSessionId: string,
      query: string,
      options?: { readonly mode?: McpToolExposureMode | undefined },
    ) => Effect.Effect<ToolSearchResult>;
    readonly isListed: (
      providerSessionId: string,
      tool: string,
      mode?: McpToolExposureMode,
    ) => boolean;
  }
>()("t3/mcp/McpToolExposure") {}

const normalizeTerm = (raw: string): string =>
  raw
    .toLowerCase()
    .replace(/[^a-z0-9_]+/gu, "_")
    .replace(/^_+|_+$/gu, "");

const isMcpToolDomain = (value: string): value is McpToolDomain => MCP_TOOL_DOMAIN_SET.has(value);

const buildAliasIndex = (
  domainBindings?: ReadonlyArray<ToolDomainBinding>,
): ReadonlyMap<string, ReadonlySet<McpToolDomain>> => {
  const index = new Map<string, Set<McpToolDomain>>();
  const addAlias = (alias: string, domain: McpToolDomain) => {
    const normalized = normalizeTerm(alias);
    if (normalized.length === 0) return;
    const set = index.get(normalized) ?? new Set<McpToolDomain>();
    set.add(domain);
    index.set(normalized, set);
  };
  for (const def of DOMAIN_DEFINITIONS) {
    addAlias(def.domain, def.domain);
    for (const alias of def.aliases) addAlias(alias, def.domain);
  }
  if (domainBindings !== undefined) {
    for (const binding of domainBindings) {
      for (const alias of binding.aliases ?? []) {
        for (const domain of binding.domains) addAlias(alias, domain);
      }
    }
  }
  return index;
};

export const resolveToolDomains = (
  toolName: string,
  extraDomains?: ReadonlyArray<McpToolDomain>,
): ReadonlyArray<McpToolDomain> => {
  const normalized = toolName.toLowerCase();
  const matched = new Set<McpToolDomain>(extraDomains);
  for (const def of DOMAIN_DEFINITIONS) {
    if (def.toolNames?.includes(normalized)) {
      matched.add(def.domain);
      continue;
    }
    if (def.toolPrefixes?.some((prefix) => normalized.startsWith(prefix))) {
      matched.add(def.domain);
      continue;
    }
    if (def.toolSuffixes?.some((suffix) => normalized.endsWith(suffix))) {
      matched.add(def.domain);
    }
  }
  return [...matched];
};

interface ParsedQuery {
  readonly explicitDomains: ReadonlySet<McpToolDomain>;
  readonly implicitDomains: ReadonlySet<McpToolDomain>;
  readonly terms: ReadonlyArray<string>;
}

const parseQuery = (
  query: string,
  aliasIndex: ReadonlyMap<string, ReadonlySet<McpToolDomain>>,
): ParsedQuery => {
  const explicitDomains = new Set<McpToolDomain>();
  const remainingParts: Array<string> = [];
  for (const token of query.trim().split(/\s+/u)) {
    if (token.length === 0) continue;
    const lower = token.toLowerCase();
    if (lower.startsWith("domain:")) {
      const target = normalizeTerm(lower.slice("domain:".length));
      if (isMcpToolDomain(target)) {
        explicitDomains.add(target);
        continue;
      }
      const mapped = aliasIndex.get(target);
      if (mapped !== undefined && mapped.size > 0) {
        for (const domain of mapped) explicitDomains.add(domain);
        continue;
      }
    }
    remainingParts.push(token);
  }
  const terms = remainingParts
    .join(" ")
    .toLowerCase()
    .split(/[^a-z0-9_]+/u)
    .filter(Boolean);
  if (terms.some((term) => term === "remind" || term === "reminder" || term === "reminders")) {
    terms.push("schedule_task");
  }
  const implicitDomains = new Set<McpToolDomain>();
  for (const term of terms) {
    const mapped = aliasIndex.get(term);
    if (mapped === undefined) continue;
    for (const domain of mapped) implicitDomains.add(domain);
  }
  return { explicitDomains, implicitDomains, terms };
};

const score = (
  tool: Pick<SearchableTool, "name" | "description">,
  toolDomains: ReadonlyArray<McpToolDomain>,
  toolAliases: ReadonlySet<string>,
  parsed: ParsedQuery,
): number => {
  if (
    parsed.explicitDomains.size > 0 &&
    !toolDomains.some((domain) => parsed.explicitDomains.has(domain))
  ) {
    return 0;
  }
  const name = tool.name.toLowerCase();
  const description = tool.description.toLowerCase();
  let total = 0;
  for (const domain of toolDomains) {
    if (parsed.explicitDomains.has(domain)) total += 50;
    else if (parsed.implicitDomains.has(domain)) total += 20;
  }
  for (const term of parsed.terms) {
    if (term === name) total += 100;
    else if (toolAliases.has(term)) total += 15;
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
  makeOptions?: MakeMcpToolExposureOptions,
) => {
  const loaded = new Map<string, Set<string>>();
  const bindingByTool = new Map<string, ToolDomainBinding>();
  for (const binding of makeOptions?.domainBindings ?? []) {
    bindingByTool.set(binding.toolName.toLowerCase(), binding);
  }
  const aliasIndex = buildAliasIndex(makeOptions?.domainBindings);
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
    search: Effect.fn("McpToolExposure.search")(function* (providerSessionId, query, options) {
      const parsed = parseQuery(query, aliasIndex);
      const isDomainQuery = parsed.explicitDomains.size > 0 || parsed.implicitDomains.size > 0;
      const maxResults = isDomainQuery ? MAX_DOMAIN_RESULTS : MAX_RESULTS;
      const matches = tools()
        .filter(
          (tool) =>
            tool.name !== TOOL_SEARCH &&
            tool.name !== TOOL_CALL &&
            (tool.isEnabled === undefined || tool.isEnabled()),
        )
        .map((tool) => {
          const binding = bindingByTool.get(tool.name.toLowerCase());
          const extraDomains = [...(tool.domains ?? []), ...(binding?.domains ?? [])];
          const toolDomains = resolveToolDomains(tool.name, extraDomains);
          const toolAliases = new Set<string>(
            [...(tool.aliases ?? []), ...(binding?.aliases ?? [])]
              .map(normalizeTerm)
              .filter(Boolean),
          );
          return {
            tool,
            score: score(tool, toolDomains, toolAliases, parsed),
            prefixed: startsWithTerm(tool, parsed.terms),
          };
        })
        .filter((match) => match.score > 0)
        .sort((a, b) => b.score - a.score || Number(b.prefixed) - Number(a.prefixed));
      const found = matches.slice(0, maxResults).map((match) => match.tool);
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
          providerSessionId,
          found.map((tool) => tool.name),
        );
        yield* announceListChanged();
      }
      return searchResult(
        found.map(({ name, description }) => ({ name, description })),
        matches.length,
      );
    }),
    isListed: (providerSessionId, tool, mode = "deferred") =>
      mode === "deferred-proxy"
        ? PROXY_DIRECT_TOOLS.has(tool)
        : DIRECT_TOOLS.has(tool) || loaded.get(providerSessionId)?.has(tool) === true,
  });
};
