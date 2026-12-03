import type { OrchestrationV2CommandSummaryChip } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { positionalArgs } from "./commandLine.ts";
import type {
  CommandInvocation,
  CommandViewDefinition,
  GatewayScalar,
  GatewayToolView,
  JiraIssueView,
  SlackSearchView,
} from "./types.ts";

const VALUE_FLAGS = new Set(["-a", "--format", "--jq", "--fields", "--shape"]);
const MAX_TABLE_ROWS = 50;
const MAX_TABLE_COLUMNS = 8;
const CALL_VIEW = "mcp-gateway.call";
const OptionalString = Schema.optional(Schema.NullOr(Schema.String));
const OptionalName = Schema.optional(Schema.NullOr(Schema.Struct({ name: Schema.String })));
const JsonObject = Schema.Record(Schema.String, Schema.Unknown);

const JiraIssueJson = Schema.Struct({
  success: Schema.Literal(true),
  issue: Schema.Struct({
    key: Schema.String,
    summary: Schema.String,
    status: Schema.Struct({ name: Schema.String }),
    issueType: OptionalName,
    priority: OptionalName,
    assignee: Schema.optional(Schema.NullOr(Schema.Struct({ displayName: Schema.String }))),
    updated: OptionalString,
    self: OptionalString,
  }),
});

const SlackSearchJson = Schema.Struct({
  ok: Schema.Literal(true),
  results: Schema.Struct({
    messages: Schema.Array(
      Schema.Struct({
        channel_name: OptionalString,
        channel_id: OptionalString,
        author_name: OptionalString,
        author_user_id: OptionalString,
        message_ts: Schema.String,
        content: Schema.String,
        reply_count: Schema.optional(
          Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
        ),
      }),
    ),
    channels: Schema.Array(JsonObject),
  }),
});

const decodeJiraIssue = Schema.decodeUnknownOption(JiraIssueJson);
const decodeSlackSearch = Schema.decodeUnknownOption(SlackSearchJson);
const decodeObject = Schema.decodeUnknownOption(JsonObject);

/** The tool a `mcp-gateway call TOOL …` invocation names, if it is one. */
export function gatewayTool(invocation: CommandInvocation): string | undefined {
  const [action, tool] = positionalArgs(invocation.args, VALUE_FLAGS);
  return action === "call" && tool ? tool : undefined;
}

/** The `-a key=value` arguments of a gateway call, in the order given. */
export function gatewayCallArguments({ args }: CommandInvocation): ReadonlyMap<string, string> {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") break;
    const value = arg === "-a" ? args[++index] : arg.startsWith("-a=") ? arg.slice(3) : undefined;
    const equals = value?.indexOf("=") ?? -1;
    if (value !== undefined && equals > 0) {
      values.set(value.slice(0, equals), value.slice(equals + 1));
    }
  }
  return values;
}

// The gateway's GitLab tools carry no prefix, so they are named one by one.
const GITLAB_TOOLS = new Set(["get-pipeline-jobs"]);

export function gatewayService(tool: string): string | undefined {
  if (tool.startsWith("jira_")) return "Jira";
  if (tool.startsWith("slack_")) return "Slack";
  if (tool.startsWith("confluence_")) return "Confluence";
  if (tool.startsWith("gitlab_") || GITLAB_TOOLS.has(tool)) return "GitLab";
  return undefined;
}

const SUBJECT_KEYS = ["issueKey", "issue_key", "query"] as const;

/** The argument a call is about, which the summary names as its subject. */
export function gatewaySubjectArgument(
  args: ReadonlyMap<string, string>,
): readonly [key: string, value: string] | undefined {
  for (const key of SUBJECT_KEYS) {
    const value = args.get(key);
    if (value) return [key, value];
  }
  return undefined;
}

function matchCall(invocation: CommandInvocation, tool: string) {
  const subject = gatewaySubjectArgument(gatewayCallArguments(invocation))?.[1] ?? tool;
  const service = gatewayService(tool);
  const match = { view: CALL_VIEW, subject } as const;
  return service === undefined ? match : { ...match, service };
}

function acceptsGatewayOutput(invocation: CommandInvocation): boolean {
  return !gatewayCallArguments(invocation).has("result_query");
}

const jiraIssueView: CommandViewDefinition<JiraIssueView> = {
  program: "mcp-gateway",
  match(invocation) {
    const tool = gatewayTool(invocation);
    return tool === "jira_get_issue" ? matchCall(invocation, tool) : null;
  },
  acceptsOutput: acceptsGatewayOutput,
  decode(json) {
    return Option.getOrUndefined(
      Option.map(decodeJiraIssue(json), ({ issue }) => ({
        view: CALL_VIEW,
        kind: "jiraIssue" as const,
        key: issue.key,
        summary: issue.summary,
        status: issue.status.name,
        issueType: issue.issueType?.name,
        priority: issue.priority?.name,
        assignee: issue.assignee?.displayName,
        updated: issue.updated ?? undefined,
        url: issue.self ?? undefined,
      })),
    );
  },
  chips(view) {
    const chips: OrchestrationV2CommandSummaryChip[] = [
      { fact: "status", value: view.status, tone: "info" },
    ];
    if (view.issueType !== undefined) chips.push({ fact: "issueType", value: view.issueType });
    if (view.priority !== undefined) chips.push({ fact: "priority", value: view.priority });
    return chips;
  },
};

const slackSearchView: CommandViewDefinition<SlackSearchView> = {
  program: "mcp-gateway",
  match(invocation) {
    const tool = gatewayTool(invocation);
    return tool === "slack_search" ? matchCall(invocation, tool) : null;
  },
  acceptsOutput: acceptsGatewayOutput,
  decode(json) {
    return Option.getOrUndefined(
      Option.map(decodeSlackSearch(json), ({ results }) => ({
        view: CALL_VIEW,
        kind: "slackSearch" as const,
        messages: results.messages.map((message) => ({
          channel: message.channel_name || message.channel_id || undefined,
          user: message.author_name || message.author_user_id || undefined,
          ts: message.message_ts,
          text: message.content,
          replyCount: message.reply_count ?? undefined,
        })),
        channelCount: results.channels.length,
      })),
    );
  },
  chips(view) {
    return [
      { fact: "messages", count: view.messages.length },
      { fact: "channels", count: view.channelCount },
    ];
  },
};

function isJsonObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isScalar(value: unknown): value is GatewayScalar {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

function toTable(
  key: string,
  entries: ReadonlyArray<Readonly<Record<string, unknown>>>,
): NonNullable<GatewayToolView["table"]> {
  const rows = entries.slice(0, MAX_TABLE_ROWS);
  const columns = new Set<string>();
  for (const row of rows) {
    for (const column of Object.keys(row)) {
      columns.add(column);
      if (columns.size === MAX_TABLE_COLUMNS) break;
    }
    if (columns.size === MAX_TABLE_COLUMNS) break;
  }
  return {
    key,
    columns: Array.from(columns),
    rows: rows.map((row) =>
      Object.fromEntries(Object.entries(row).filter(([column]) => columns.has(column))),
    ),
    total: entries.length,
  };
}

const genericView: CommandViewDefinition<GatewayToolView> = {
  program: "mcp-gateway",
  match(invocation) {
    const tool = gatewayTool(invocation);
    return tool === undefined ? null : matchCall(invocation, tool);
  },
  acceptsOutput: acceptsGatewayOutput,
  decode(json) {
    const object = Option.getOrUndefined(decodeObject(json));
    if (object === undefined) return undefined;
    const scalars: Array<{ key: string; value: GatewayScalar }> = [];
    let table: GatewayToolView["table"];
    for (const [key, value] of Object.entries(object)) {
      if (isScalar(value)) scalars.push({ key, value });
      else if (
        table === undefined &&
        Array.isArray(value) &&
        value.length > 0 &&
        value.every(isJsonObject)
      ) {
        table = toTable(key, value);
      }
    }
    return { view: CALL_VIEW, kind: "generic", scalars, table };
  },
  chips: (view) => [{ fact: "results", count: view.table?.total ?? 0 }],
};

export const mcpGatewayDefinitions: ReadonlyArray<CommandViewDefinition> = [
  jiraIssueView,
  slackSearchView,
  genericView,
];
