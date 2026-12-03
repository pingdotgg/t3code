import type { OrchestrationV2CommandSummary } from "@t3tools/contracts";
import {
  analyzeCommandLine,
  gatewayCallArguments,
  gatewaySubjectArgument,
  gatewayTool,
  optionValue,
  type CommandInvocation,
} from "@t3tools/shared/commandViews";

export type CommandCallVerb =
  | "getIssue"
  | "searchIssues"
  | "searchMessages"
  | "readChannel"
  | "searchPages"
  | "readPage"
  | "listPipelineJobs"
  | "searchConversations"
  | "findSessions";

export type CommandCallToken =
  | { readonly kind: "arg"; readonly key: string; readonly value: string }
  | { readonly kind: "shaping"; readonly flag: string }
  | { readonly kind: "allRepos" }
  | { readonly kind: "since" | "repo" | "branch"; readonly value: string };

export interface CommandCallDetail {
  /** Undefined when the tool has no wording of its own; the row then names `tool`. */
  readonly verb: CommandCallVerb | undefined;
  readonly tool: string | undefined;
  readonly subject: string | undefined;
  readonly quoted: boolean;
  readonly tokens: ReadonlyArray<CommandCallToken>;
}

const GATEWAY_VERBS: Readonly<
  Record<string, { readonly verb: CommandCallVerb; readonly subjectKey?: string }>
> = {
  jira_get_issue: { verb: "getIssue" },
  jira_search: { verb: "searchIssues", subjectKey: "jql" },
  jira_search_issues: { verb: "searchIssues", subjectKey: "jql" },
  slack_search: { verb: "searchMessages" },
  slack_get_channel_history: { verb: "readChannel", subjectKey: "channel" },
  slack_channel_history: { verb: "readChannel", subjectKey: "channel" },
  confluence_search: { verb: "searchPages", subjectKey: "cql" },
  confluence_get_page: { verb: "readPage", subjectKey: "page_id" },
  "get-pipeline-jobs": { verb: "listPipelineJobs", subjectKey: "pipeline_id" },
};

const QUOTED_KEYS = new Set(["query", "jql", "cql"]);

// Flags that reshape what the gateway prints, so the result a row shows is partial.
const GATEWAY_SHAPING_FLAGS = new Set([
  "--jq",
  "--fields",
  "--shape",
  "--format",
  "--items",
  "--each",
  "--all",
]);

const RECALL_VALUE_FLAGS = [
  "--since",
  "--until",
  "--repo",
  "--branch",
  "--agent",
  "--session",
  "--not",
  "--limit",
  "--hits",
  "--budget",
  "--max-bytes",
  "--format",
  "--chars",
  "--around",
];

function gatewayDetail(invocation: CommandInvocation): CommandCallDetail | null {
  const tool = gatewayTool(invocation);
  if (tool === undefined) return null;
  const args = gatewayCallArguments(invocation);
  const known = GATEWAY_VERBS[tool];
  const preferred = known?.subjectKey;
  const subjectArgument =
    preferred !== undefined && args.get(preferred)
      ? ([preferred, args.get(preferred)!] as const)
      : gatewaySubjectArgument(args);
  const tokens: CommandCallToken[] = [];
  for (const [key, value] of args) {
    if (key === subjectArgument?.[0]) continue;
    tokens.push(
      key === "result_query" ? { kind: "shaping", flag: key } : { kind: "arg", key, value },
    );
  }
  for (const arg of invocation.args) {
    const flag = arg.split("=", 1)[0]!;
    if (!GATEWAY_SHAPING_FLAGS.has(flag)) continue;
    if (flag === "--format" && optionValue(invocation.args, ["--format"]) === "json") continue;
    tokens.push({ kind: "shaping", flag });
  }
  return {
    verb: known?.verb,
    tool: known === undefined ? tool : undefined,
    subject: subjectArgument?.[1],
    quoted: subjectArgument !== undefined && QUOTED_KEYS.has(subjectArgument[0]),
    tokens,
  };
}

function recallDetail(invocation: CommandInvocation): CommandCallDetail | null {
  const [subcommand, ...rest] = invocation.args;
  const verb =
    subcommand === "turns" ? "searchConversations" : subcommand === "find" ? "findSessions" : null;
  if (verb === null) return null;
  const valueFlags = new Set(RECALL_VALUE_FLAGS);
  const words: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    if (arg.startsWith("-")) {
      if (valueFlags.has(arg)) index += 1;
      continue;
    }
    words.push(arg);
  }
  const tokens: CommandCallToken[] = [];
  if (rest.includes("--all")) tokens.push({ kind: "allRepos" });
  for (const kind of ["since", "repo", "branch"] as const) {
    const value = optionValue(rest, [`--${kind}`]);
    if (value) tokens.push({ kind, value });
  }
  const query = words.join(" ");
  return {
    verb,
    tool: undefined,
    subject: query || undefined,
    quoted: query !== "",
    tokens,
  };
}

/** How a row in a command run names its call; null when the CLI's own title already says it. */
export function commandCallDetail(rawCommand: string): CommandCallDetail | null {
  const invocation = analyzeCommandLine(rawCommand);
  if (invocation === null) return null;
  switch (invocation.program) {
    case "mcp-gateway":
      return gatewayDetail(invocation);
    case "recall":
      return recallDetail(invocation);
    default:
      return null;
  }
}

/** The logo a call shows: its gateway service, else its CLI. */
export function commandRunMarkKey(summary: OrchestrationV2CommandSummary): string {
  return summary.service ?? summary.view.slice(0, summary.view.indexOf("."));
}

export interface CommandRunCall {
  readonly summary: OrchestrationV2CommandSummary;
  readonly running: boolean;
  readonly failed: boolean;
  readonly startedAtMs: number | null;
  readonly completedAtMs: number | null;
}

export interface CommandRunHeaderModel {
  /** Logo keys in the order the run first reached them. */
  readonly marks: ReadonlyArray<string>;
  /** Logos of calls still running. */
  readonly runningMarks: ReadonlySet<string>;
  readonly callCount: number;
  readonly failedCount: number;
  /** Wall time from the first call's start to the last call's end; null while any call runs. */
  readonly durationSeconds: number | null;
}

export function commandRunHeaderModel(calls: ReadonlyArray<CommandRunCall>): CommandRunHeaderModel {
  const marks: string[] = [];
  const runningMarks = new Set<string>();
  for (const call of calls) {
    const mark = commandRunMarkKey(call.summary);
    if (!marks.includes(mark)) marks.push(mark);
    if (call.running) runningMarks.add(mark);
  }
  const started = calls[0]?.startedAtMs ?? null;
  const completed = calls.at(-1)?.completedAtMs ?? null;
  return {
    marks,
    runningMarks,
    callCount: calls.length,
    failedCount: calls.filter((call) => call.failed).length,
    durationSeconds:
      runningMarks.size === 0 && started !== null && completed !== null && completed >= started
        ? (completed - started) / 1000
        : null,
  };
}
