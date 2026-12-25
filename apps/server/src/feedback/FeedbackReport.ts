import { AgentFeedbackKind, AgentFeedbackTrace } from "@t2code/contracts/agentFeedback";
import { resolveT2McpToolId } from "@t2code/shared/t2McpToolPresentation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

// Code points, as the scrubber caps them, so a valid input stays a valid report after redaction.
const FeedbackText = Schema.String.check(Schema.isMaxCodePoints(300));

/** Turns the outline of a requested report covers at least. */
export const FEEDBACK_TRACE_TURNS = 5;

const reportFields = {
  kind: AgentFeedbackKind,
  subject: Schema.String.annotate({ description: "T2 tool name, `t2` command, or `general`." }),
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

/** What `t2_feedback` answers for a requested report: shown to the user, not yet sent. */
export const FeedbackAwaitingApproval = Schema.Struct({
  status: Schema.Literal("awaiting_approval"),
  note: Schema.String,
});
export type FeedbackAwaitingApproval = typeof FeedbackAwaitingApproval.Type;

export const FEEDBACK_OFF_MESSAGE =
  "Agent feedback is off. Turn it on in T2 Code under Settings > Maintenance, then try again.";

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
// Reports from no turn, such as `t2 feedback`, have no turn to count in.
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

/** The MCP client label `t2 feedback` signs in with, so its reports count as `cli`. */
export const FEEDBACK_CLI_CLIENT_LABEL = "t2 feedback cli";

/** Listed `t2` command paths a report may name. */
export const T2_CLI_COMMANDS: ReadonlyArray<string> = [
  "t2",
  "t2 help",
  "t2 serve",
  "t2 app",
  "t2 pair",
  "t2 auth",
  "t2 auth connect-device",
  "t2 auth connect-device approve",
  "t2 auth connect-device list",
  "t2 auth connect-device revoke",
  "t2 auth pairing",
  "t2 auth pairing create",
  "t2 auth pairing list",
  "t2 auth pairing revoke",
  "t2 auth session",
  "t2 auth session issue",
  "t2 auth session list",
  "t2 auth session revoke",
  "t2 environment",
  "t2 environment name",
  "t2 environment link",
  "t2 environment list",
  "t2 environment unlink",
  "t2 mcp",
  "t2 mcp url",
  "t2 browser",
  "t2 browser open",
  "t2 browser setup",
  "t2 project",
  "t2 project add",
  "t2 project remove",
  "t2 project rename",
  "t2 thread",
  "t2 thread list",
  "t2 thread start",
  "t2 thread send",
  "t2 thread show",
  "t2 thread configure",
  "t2 thread settle",
  "t2 thread unsettle",
  "t2 usage",
  "t2 usage limits",
  "t2 usage tokens",
  "t2 usage cost",
  "t2 feedback",
  "t2 feedback list",
  "t2 workflow",
  "t2 workflow start",
  "t2 workflow list",
  "t2 workflow show",
  "t2 workflow resume",
  "t2 workflow cancel",
  "t2 workflow signal",
  "t2 workflow withdraw",
  "t2 workflow questions",
  "t2 workflow hooks",
  "t2 workflow store",
  "t2 workflow store list",
  "t2 workflow store set",
  "t2 workflow store delete",
  "t2 up",
  "t2 status",
  "t2 service",
  "t2 service install",
  "t2 service restart",
  "t2 service uninstall",
  "t2 service status",
  "t2 service protect",
  "t2 update",
  "t2 exec",
  "t2 install",
  "t2 uninstall",
  "t2 theme",
  "t2 theme set",
  "t2 theme clear",
  "t2 theme show",
  "t2 trace",
  "t2 trace summary",
  "t2 doctor",
  "t2 policy",
  "t2 policy show",
  "t2 policy check",
  "t2 policy templates",
  "t2 policy settings",
  "t2 policy sign",
  "t2 triage",
  "t2 connect",
  "t2 connect link",
  "t2 connect login",
  "t2 connect logout",
  "t2 connect publish",
  "t2 connect request",
  "t2 connect request status",
  "t2 connect request cancel",
  "t2 connect status",
  "t2 connect unlink",
];

export type FeedbackInput = typeof FeedbackInput.Type;
export type FeedbackReport = typeof FeedbackReport.Type;

// The shared resolver knows the presented tools; the prefix covers the rest, such as these.
// Codex also registers `t2-code-direct` for T2 tools it keeps out of Code Mode.
const T2_PREFIX = /^(?:mcp[-_]{1,2})?t2[-_]?code(?:[-_]direct)?(?:_{1,2}|[.:/])/iu;

/** The bare name of a registered T2 tool however a provider prefixed it, else undefined. */
export const resolveT2ToolName = (name: string, toolNames: ReadonlyArray<string>) => {
  const tool = resolveT2McpToolId(name) ?? name.replace(T2_PREFIX, "");
  if (toolNames.includes(tool)) return tool;
  // OpenCode 2 prefixes tools with `t2-code-<thread>_`, underscores and all: the longest name wins.
  if (!/^t2-code-/iu.test(name)) return undefined;
  return toolNames
    .filter((candidate) => name.endsWith(`_${candidate}`))
    .toSorted((a, b) => b.length - a.length)[0];
};

/**
 * The stored subject: a T2 tool, a `t2` command, or `general` for anything else. An agent names
 * what it had trouble with, such as a bundled CLI; refusing that loses the report, and storing it
 * would send its free text.
 */
export const resolveFeedbackSubject = (value: string, toolNames: ReadonlyArray<string>) => {
  const subject = value.trim();
  if (T2_CLI_COMMANDS.includes(subject)) return subject;
  return resolveT2ToolName(subject, toolNames) ?? "general";
};
