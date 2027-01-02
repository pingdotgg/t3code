import { AgentFeedbackKind, AgentFeedbackTrace } from "@t3tools/contracts/agentFeedback";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

// Code points, as the scrubber caps them, so a valid input stays a valid report after redaction.
const FeedbackText = Schema.String.check(Schema.isMaxCodePoints(300));

/** Turns the outline of a requested report covers at least. */
export const FEEDBACK_TRACE_TURNS = 5;

const reportFields = {
  kind: AgentFeedbackKind,
  subject: Schema.String.annotate({ description: "T3 tool name, `t3` command, or `general`." }),
  expected: FeedbackText,
  actual: FeedbackText,
  workaround: FeedbackText.annotate({ description: "What you did instead, or empty." }),
  // Annotate before the default: an annotation after it never reaches the JSON schema.
  userRequested: Schema.Boolean.annotate({ description: "The user asked for this report." }).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(false)),
  ),
};

export const FeedbackInput = Schema.Struct({
  ...reportFields,
  turns: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
    .annotate({
      description: "How many recent turns, counting this one, the problem spans.",
    })
    .pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
});

export const FeedbackTrace = AgentFeedbackTrace;
export type FeedbackTrace = AgentFeedbackTrace;

const storedFields = {
  id: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  source: Schema.Literals(["mcp", "cli"]),
  sent: Schema.Boolean,
};

export const FeedbackReport = Schema.Struct({
  ...reportFields,
  ...storedFields,
  trace: Schema.NullOr(FeedbackTrace),
});

export const automaticFeedbackNote = (sent: boolean) =>
  sent
    ? "Queued metadata for delivery, including kind and subject. The report text (expected, actual, workaround), threadId, id and createdAt stayed local. No conversation was sent."
    : "Saved locally. Nothing was sent.";

/** The local report and delivery status for automatic feedback. */
export const FeedbackSubmitResult = Schema.Struct({
  ...reportFields,
  ...storedFields,
  note: Schema.optionalKey(Schema.String),
  trace: Schema.NullOr(FeedbackTrace.mapFields(Struct.omit(["entries"]))),
});

export const FEEDBACK_AWAITING_APPROVAL_NOTE =
  "The user sees this report in a card and chooses there whether to send it and whether to include the conversation. Nothing is sent until they do, and you will not learn their choice. Do not wait for it or send it another way. Call again only if the user asks to change it; that shows a new card.";

/** Telemetry can resume before the user answers, so this does not promise either outcome. */
export const FEEDBACK_AWAITING_APPROVAL_TELEMETRY_OFF_NOTE = `${FEEDBACK_AWAITING_APPROVAL_NOTE} Telemetry is off or paused right now. If it still is when they choose Send, the report stays on this machine and does not reach the T3 team.`;

/** What `t3_feedback` answers for a requested report: shown to the user, not yet sent. */
export const FeedbackAwaitingApproval = Schema.Struct({
  status: Schema.Literal("awaiting_approval"),
  note: Schema.String,
});
export type FeedbackAwaitingApproval = typeof FeedbackAwaitingApproval.Type;

export const FEEDBACK_OFF_MESSAGE =
  "Agent feedback is off. Turn it on in T3 Code under Settings > Maintenance, then try again.";

export class FeedbackOffError extends Schema.TaggedError<FeedbackOffError>()(
  "FeedbackOffError",
  {},
) {
  override get message() {
    return FEEDBACK_OFF_MESSAGE;
  }
}

export type FeedbackSource = "mcp" | "cli";

// Requested reports count when their card is shown, unprompted ones when stored.
export const MAX_REPORTS_PER_TURN = 3;
// Reports from no turn, such as `t3 feedback`, have no turn to count in.
export const MAX_REPORTS_OUTSIDE_TURNS_PER_HOUR = 10;

// One machine sends a problem (a subject and the failed call it follows) once in this long, so a
// day's reports of a problem count machines. Repeats are kept here and not sent.
export const REPEAT_REPORT_WINDOW_HOURS = 24;

// Storing a report deletes those older than this. Must stay above the windows the limits read.
export const REPORT_RETENTION_DAYS = 90;

export class FeedbackLimitError extends Schema.TaggedError<FeedbackLimitError>()(
  "FeedbackLimitError",
  { scope: Schema.Literals(["turn", "hour", "cards"]) },
) {
  override get message() {
    switch (this.scope) {
      case "turn":
        return `This turn already sent ${MAX_REPORTS_PER_TURN} agent feedback reports; nothing was sent.`;
      case "cards":
        return `This turn already showed the user ${MAX_REPORTS_PER_TURN} agent feedback reports to approve; nothing was shown.`;
      case "hour":
        return `This machine already sent ${MAX_REPORTS_OUTSIDE_TURNS_PER_HOUR} agent feedback reports outside a turn in the last hour; nothing was sent.`;
    }
  }
}

export class FeedbackNotRequestedError extends Schema.TaggedError<FeedbackNotRequestedError>()(
  "FeedbackNotRequestedError",
  { source: Schema.Literals(["mcp", "cli"]) },
) {
  override get message() {
    return this.source === "cli"
      ? "Agent feedback is set to When I ask: ask your agent in a thread to send it, so you can approve what is sent."
      : "Agent feedback is set to When I ask: send a report only when the user asks for one.";
  }
}

export class FeedbackStorageError extends Schema.TaggedError<FeedbackStorageError>()(
  "FeedbackStorageError",
  { cause: Schema.Defect() },
) {
  override get message() {
    return "Could not save agent feedback.";
  }
}

/** The MCP client label `t3 feedback` signs in with, so its reports count as `cli`. */
export const FEEDBACK_CLI_CLIENT_LABEL = "t3 feedback cli";

/** Listed `t3` command paths a report may name. */
const T3_CLI_COMMANDS: ReadonlyArray<string> = [
  "t3",
  "t3 help",
  "t3 serve",
  "t3 app",
  "t3 pair",
  "t3 auth",
  "t3 auth connect-device",
  "t3 auth connect-device approve",
  "t3 auth connect-device list",
  "t3 auth connect-device revoke",
  "t3 auth pairing",
  "t3 auth pairing create",
  "t3 auth pairing list",
  "t3 auth pairing revoke",
  "t3 auth session",
  "t3 auth session issue",
  "t3 auth session list",
  "t3 auth session revoke",
  "t3 environment",
  "t3 environment name",
  "t3 environment link",
  "t3 environment list",
  "t3 environment unlink",
  "t3 mcp",
  "t3 mcp url",
  "t3 browser",
  "t3 browser open",
  "t3 browser setup",
  "t3 project",
  "t3 project add",
  "t3 project remove",
  "t3 project rename",
  "t3 project list",
  "t3 worktree",
  "t3 worktree list",
  "t3 worktree remove",
  "t3 thread",
  "t3 thread list",
  "t3 thread start",
  "t3 thread send",
  "t3 thread show",
  "t3 thread configure",
  "t3 thread settle",
  "t3 thread unsettle",
  "t3 thread resume",
  "t3 thread pr-autofix",
  "t3 thread watch-gate",
  "t3 usage",
  "t3 usage limits",
  "t3 usage tokens",
  "t3 usage cost",
  "t3 swarm",
  "t3 swarm list",
  "t3 swarm status",
  "t3 swarm start",
  "t3 swarm pause",
  "t3 swarm resume",
  "t3 swarm cancel",
  "t3 import-session",
  "t3 import-session list",
  "t3 import-session import",
  "t3 clean",
  "t3 clean scan",
  "t3 clean run",
  "t3 autofix",
  "t3 autofix list",
  "t3 autofix create",
  "t3 autofix enable",
  "t3 autofix disable",
  "t3 autofix delete",
  "t3 autofix test",
  "t3 autofix run",
  "t3 autofix runs",
  "t3 autofix cancel",
  "t3 autofix retry",
  "t3 fallback",
  "t3 fallback show",
  "t3 fallback setup",
  "t3 fallback set",
  "t3 fallback disable",
  "t3 fallback reset",
  "t3 fallback devices",
  "t3 fallback quota",
  "t3 fallback redeem-credit",
  "t3 migrate",
  "t3 migrate status",
  "t3 migrate to-akcode",
  "t3 migrate to-t3code",
  "t3 migrate data-dir",
  "t3 migrate desktop-launcher",
  "t3 migrate install-headless",
  "t3 migrate shell-progress",
  "t3 feedback",
  "t3 feedback list",
  "t3 workflow",
  "t3 workflow start",
  "t3 workflow list",
  "t3 workflow show",
  "t3 workflow resume",
  "t3 workflow cancel",
  "t3 workflow signal",
  "t3 workflow withdraw",
  "t3 workflow questions",
  "t3 workflow hooks",
  "t3 workflow store",
  "t3 workflow store list",
  "t3 workflow store set",
  "t3 workflow store delete",
  "t3 up",
  "t3 status",
  "t3 service",
  "t3 service install",
  "t3 service restart",
  "t3 service uninstall",
  "t3 service status",
  "t3 service protect",
  "t3 update",
  "t3 install",
  "t3 uninstall",
  "t3 theme",
  "t3 theme set",
  "t3 theme clear",
  "t3 theme show",
  "t3 trace",
  "t3 trace summary",
  "t3 doctor",
  "t3 policy",
  "t3 policy show",
  "t3 policy check",
  "t3 policy templates",
  "t3 policy settings",
  "t3 policy sign",
  "t3 triage",
  "t3 connect",
  "t3 connect link",
  "t3 connect login",
  "t3 connect logout",
  "t3 connect publish",
  "t3 connect request",
  "t3 connect request status",
  "t3 connect request cancel",
  "t3 connect status",
  "t3 connect unlink",
];

export type FeedbackInput = typeof FeedbackInput.Type;
export type FeedbackReport = typeof FeedbackReport.Type;

// The shared resolver knows the presented tools; the prefix covers the rest, such as these.
// Codex also registers `t3-code-direct` for T3 tools it keeps out of Code Mode.
const T3_PREFIX = /^(?:mcp[-_]{1,2})?t3[-_]?code(?:[-_]direct)?(?:_{1,2}|[.:/])/iu;

/** The bare name of a registered T3 tool however a provider prefixed it, else undefined. */
export const resolveT3ToolName = (name: string, toolNames: ReadonlyArray<string>) => {
  const tool = resolveT3McpToolId(name) ?? name.replace(T3_PREFIX, "");
  if (toolNames.includes(tool)) return tool;
  // OpenCode 2 prefixes tools with `t3-code-<thread>_`, underscores and all: the longest name wins.
  if (!/^t3-code-/iu.test(name)) return undefined;
  return toolNames
    .filter((candidate) => name.endsWith(`_${candidate}`))
    .toSorted((a, b) => b.length - a.length)[0];
};

/**
 * The stored subject: a T3 tool, a `t3` command, or `general` for anything else. An agent names
 * what it had trouble with, such as a bundled CLI; refusing that loses the report, and storing it
 * would send its free text.
 */
export const resolveFeedbackSubject = (value: string, toolNames: ReadonlyArray<string>) => {
  const subject = value.trim();
  if (T3_CLI_COMMANDS.includes(subject)) return subject;
  return resolveT3ToolName(subject, toolNames) ?? "general";
};
