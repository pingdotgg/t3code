import { AgentFeedbackKind, AgentFeedbackTrace } from "@t3tools/contracts";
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
  subject: Schema.String.annotate({ description: "mncode tool name, `mn` command, or `general`." }),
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

/** What `mn_feedback` answers for a requested report: shown to the user, not yet sent. */
export const FeedbackAwaitingApproval = Schema.Struct({
  status: Schema.Literal("awaiting_approval"),
  note: Schema.String,
});
export type FeedbackAwaitingApproval = typeof FeedbackAwaitingApproval.Type;

export const FEEDBACK_OFF_MESSAGE =
  "Agent feedback is off. Turn it on in mncode under Settings > Maintenance, then try again.";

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

/** The MCP client label `mn feedback` signs in with, so its reports count as `cli`. */
export const FEEDBACK_CLI_CLIENT_LABEL = "mn feedback cli";

/** Listed CLI command suffixes accepted under both `mn` and legacy `t3`. */
const CLI_COMMAND_SUFFIXES: ReadonlyArray<string> = [
  "",
  "help",
  "serve",
  "app",
  "pair",
  "auth",
  "auth connect-device",
  "auth connect-device approve",
  "auth connect-device list",
  "auth connect-device revoke",
  "auth pairing",
  "auth pairing create",
  "auth pairing list",
  "auth pairing revoke",
  "auth session",
  "auth session issue",
  "auth session list",
  "auth session revoke",
  "environment",
  "environment name",
  "environment link",
  "environment list",
  "environment unlink",
  "mcp",
  "mcp url",
  "browser",
  "browser open",
  "browser setup",
  "project",
  "project add",
  "project remove",
  "project rename",
  "thread",
  "thread list",
  "thread start",
  "thread send",
  "thread show",
  "thread configure",
  "usage",
  "usage limits",
  "usage tokens",
  "usage cost",
  "feedback",
  "feedback list",
  "workflow",
  "workflow start",
  "workflow list",
  "workflow show",
  "workflow resume",
  "workflow cancel",
  "workflow signal",
  "workflow withdraw",
  "workflow questions",
  "workflow hooks",
  "workflow store",
  "workflow store list",
  "workflow store set",
  "workflow store delete",
  "up",
  "status",
  "service",
  "service install",
  "service restart",
  "service uninstall",
  "service status",
  "service protect",
  "update",
  "install",
  "uninstall",
  "theme",
  "theme set",
  "theme clear",
  "theme show",
  "trace",
  "trace summary",
  "doctor",
  "policy",
  "policy show",
  "policy check",
  "policy templates",
  "policy settings",
  "triage",
  "connect",
  "connect link",
  "connect login",
  "connect logout",
  "connect publish",
  "connect request",
  "connect request status",
  "connect request cancel",
  "connect status",
  "connect unlink",
];

const CLI_COMMANDS: ReadonlySet<string> = new Set(
  CLI_COMMAND_SUFFIXES.flatMap((suffix) =>
    suffix === "" ? ["mn", "t3"] : [`mn ${suffix}`, `t3 ${suffix}`],
  ),
);

export type FeedbackInput = typeof FeedbackInput.Type;
export type FeedbackReport = typeof FeedbackReport.Type;

// The shared resolver knows the presented tools; the prefix covers the rest, such as these.
// Codex also registers `mncode-direct` (legacy `t3-code-direct`) for mncode tools outside Code Mode.
const T3_PREFIX = /^(?:mcp[-_]{1,2})?(?:mncode|t3[-_]?code)(?:[-_]direct)?(?:_{1,2}|[.:/])/iu;

/** The bare name of a registered mncode tool however a provider prefixed it, else undefined. */
export const resolveT3ToolName = (name: string, toolNames: ReadonlyArray<string>) => {
  const raw = resolveT3McpToolId(name) ?? name.replace(T3_PREFIX, "");
  const tool = !toolNames.includes(raw) && raw.startsWith("t3_") ? `mn_${raw.slice(3)}` : raw;
  if (toolNames.includes(tool)) return tool;
  // OpenCode 2 prefixes tools with `<server>-<thread>_`, underscores and all: the longest name wins.
  if (!/^(?:mncode|t3-code)-/iu.test(name)) return undefined;
  return toolNames
    .filter((candidate) => {
      const legacy = candidate.startsWith("mn_") ? `t3_${candidate.slice(3)}` : undefined;
      return (
        name.endsWith(`_${candidate}`) || (legacy !== undefined && name.endsWith(`_${legacy}`))
      );
    })
    .toSorted((a, b) => b.length - a.length)[0];
};

/**
 * The stored subject: a mncode tool, an `mn` (or legacy `t3`) command, or `general` for anything else. An agent names
 * what it had trouble with, such as a bundled CLI; refusing that loses the report, and storing it
 * would send its free text.
 */
export const resolveFeedbackSubject = (value: string, toolNames: ReadonlyArray<string>) => {
  const subject = value.trim();
  if (CLI_COMMANDS.has(subject)) return subject;
  return resolveT3ToolName(subject, toolNames) ?? "general";
};
