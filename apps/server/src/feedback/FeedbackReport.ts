import { AgentFeedbackKind, AgentFeedbackTrace } from "@l3tools/contracts";
import { fromLegacyToolName, LEGACY_DATA_COMMANDS } from "@l3tools/shared/legacyT3";
import { resolveL3McpToolId } from "@l3tools/shared/l3McpToolPresentation";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

// Code points, as the scrubber caps them, so a valid input stays a valid report after redaction.
const FeedbackText = Schema.String.check(Schema.isMaxCodePoints(300));

/** Turns the outline of a requested report covers at least. */
export const FEEDBACK_TRACE_TURNS = 5;

const reportFields = {
  kind: AgentFeedbackKind,
  subject: Schema.String.annotate({ description: "L3 tool name, `l3` command, or `general`." }),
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

/** What `l3_feedback` answers: the report, with only the size of what its trace attached. */
export const FeedbackSubmitResult = Schema.Struct({
  ...reportFields,
  ...storedFields,
  trace: Schema.NullOr(FeedbackTrace.mapFields(Struct.omit(["entries"]))),
});

export const FEEDBACK_AWAITING_APPROVAL_NOTE =
  "The user sees this report in a card and chooses there whether to send it and whether to include the conversation. Nothing is sent until they do, and you will not learn their choice. Do not wait for it or send it another way. Call again only if the user asks to change it; that shows a new card.";

/** What `l3_feedback` answers for a requested report: shown to the user, not yet sent. */
export const FeedbackAwaitingApproval = Schema.Struct({
  status: Schema.Literal("awaiting_approval"),
  note: Schema.String,
});
export type FeedbackAwaitingApproval = typeof FeedbackAwaitingApproval.Type;

export const FEEDBACK_OFF_MESSAGE =
  "Agent feedback is off. Turn it on in L3 Code under Settings > Labs, then try again.";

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
// Reports from no turn, such as `l3 feedback`, have no turn to count in.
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

/** The MCP client label `l3 feedback` signs in with, so its reports count as `cli`. */
export const FEEDBACK_CLI_CLIENT_LABEL = "l3 feedback cli";

/** Listed `l3` command paths a report may name. A CLI test keeps this in step with binCli. */
export const L3_CLI_COMMANDS: ReadonlyArray<string> = [
  "l3",
  "l3 help",
  "l3 serve",
  "l3 app",
  "l3 pair",
  "l3 auth",
  "l3 auth pairing",
  "l3 auth pairing create",
  "l3 auth pairing list",
  "l3 auth pairing revoke",
  "l3 auth session",
  "l3 auth session issue",
  "l3 auth session list",
  "l3 auth session revoke",
  "l3 environment",
  "l3 environment link",
  "l3 environment list",
  "l3 environment unlink",
  "l3 browser",
  "l3 browser setup",
  "l3 project",
  "l3 project add",
  "l3 project remove",
  "l3 project rename",
  "l3 thread",
  "l3 thread list",
  "l3 thread start",
  "l3 thread send",
  "l3 thread show",
  "l3 feedback",
  "l3 feedback list",
  "l3 data",
  "l3 data status",
  `l3 data ${LEGACY_DATA_COMMANDS.useInPlace}`,
  `l3 data ${LEGACY_DATA_COMMANDS.copy}`,
  "l3 data fresh",
  "l3 workflow",
  "l3 workflow start",
  "l3 workflow list",
  "l3 workflow show",
  "l3 workflow resume",
  "l3 workflow cancel",
  "l3 workflow signal",
  "l3 workflow withdraw",
  "l3 workflow questions",
  "l3 workflow hooks",
  "l3 workflow store",
  "l3 workflow store list",
  "l3 workflow store set",
  "l3 workflow store delete",
  "l3 up",
  "l3 status",
  "l3 service",
  "l3 service install",
  "l3 service restart",
  "l3 service uninstall",
  "l3 service status",
  "l3 service protect",
  "l3 install",
  "l3 uninstall",
  "l3 update",
  "l3 theme",
  "l3 theme set",
  "l3 theme clear",
  "l3 theme show",
  "l3 trace",
  "l3 trace summary",
  "l3 doctor",
  "l3 policy",
  "l3 policy show",
  "l3 policy check",
  "l3 policy templates",
  "l3 policy settings",
  "l3 triage",
];

export type FeedbackInput = typeof FeedbackInput.Type;
export type FeedbackReport = typeof FeedbackReport.Type;

// The shared resolver knows the presented tools; the prefix covers the rest, such as these.
// Codex also registers `l3-code-direct` for L3 tools it keeps out of Code Mode.
const L3_PREFIX = /^(?:mcp__l3[-_]?code(?:[-_]direct)?__|l3[-_]?code(?:[-_]direct)?[.:/])/iu;

/** The bare name of a registered L3 tool however a provider prefixed it, else undefined. */
export const resolveL3ToolName = (storedName: string, toolNames: ReadonlyArray<string>) => {
  // Stored tool calls keep the names they had before the rename.
  const name = fromLegacyToolName(storedName);
  const tool = resolveL3McpToolId(name) ?? name.replace(L3_PREFIX, "");
  if (toolNames.includes(tool)) return tool;
  // OpenCode 2 prefixes tools with `l3-code-<thread>_`, underscores and all: the longest name wins.
  if (!/^l3-code-/iu.test(name)) return undefined;
  return toolNames
    .filter((candidate) => name.endsWith(`_${candidate}`))
    .toSorted((a, b) => b.length - a.length)[0];
};

/**
 * The stored subject: a L3 tool, a `l3` command, or `general` for anything else. An agent names
 * what it had trouble with, such as a bundled CLI; refusing that loses the report, and storing it
 * would send its free text.
 */
export const resolveFeedbackSubject = (value: string, toolNames: ReadonlyArray<string>) => {
  const subject = value.trim();
  if (L3_CLI_COMMANDS.includes(subject)) return subject;
  return resolveL3ToolName(subject, toolNames) ?? "general";
};
