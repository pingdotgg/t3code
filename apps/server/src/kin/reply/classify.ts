import {
  ORCHESTRATION_V2_PROVIDER_PROCESS_START_FAILURE_CODE,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  type RunId,
} from "@t3tools/contracts";

/**
 * A failure no retry fixes: the model account needs signing in again (`signin`), cannot use
 * the lead's model (`access`), the provider doesn't know that model (`model`), or its program
 * exited before the turn began, such as a binary path to nothing (`program`). The codes and the
 * last message are the adapters'.
 */
export type SetupFailure = "signin" | "access" | "model" | "program";
export function setupFailure(failure: OrchestrationV2ProviderFailure): SetupFailure | null {
  if (failure.code === ORCHESTRATION_V2_PROVIDER_PROCESS_START_FAILURE_CODE) return "program";
  if (failure.message.includes("program exited before the turn started")) return "program";
  if (failure.code === "authentication_failed" || failure.code === "api_error_401") return "signin";
  if (failure.code === "api_error_403" || failure.class === "permission_error") return "access";
  if (
    (failure.code === "api_error_400" || failure.code === "api_error_404") &&
    /\bmodel\b/i.test(failure.message)
  )
    return "model";
  return null;
}
/** Some harnesses also put their terminal diagnostic in the assistant transcript. */
export function isProviderErrorText(text: string, failure: OrchestrationV2ProviderFailure) {
  const line = normalized(text);
  return (
    line !== "" &&
    (line === normalized(failure.message) ||
      line.startsWith("API Error:") ||
      (setupFailure(failure) === "signin" && line === "Not logged in · Please run /login"))
  );
}
/** The setup failure that ended a run from `rootRunId` on, if one did. */
export function setupFailureIn(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "turnItems">,
  rootRunId: RunId,
): SetupFailure | null {
  const root = projection.runs.find((run) => run.id === rootRunId);
  if (root === undefined) return null;
  const runs = new Set(
    projection.runs.filter((run) => run.ordinal >= root.ordinal).map((run) => run.id),
  );
  for (const item of projection.turnItems) {
    // A retry the provider recovered from leaves its error item `completed`: it ended nothing.
    if (item.type !== "error" || item.status !== "failed") continue;
    if (item.runId === null || !runs.has(item.runId)) continue;
    const found = setupFailure(item.failure);
    if (found !== null) return found;
  }
  return null;
}

/** A pre-tool segment up to this long, in one paragraph, is a status note, not a message. */
const NOTE_MAX_CHARS = 160;
/** Presence labels are cut to this length. */
const LABEL_MAX_CHARS = 60;

/** Kin asks this once when a turn owed words and ended with none (`KinReplyBridge.complete`). */
export const UPDATES_RESCUE_PROMPT =
  "You ended with only updates, and an update is not your reply. Write your reply now as plain text.";

export const RESCUE_PROMPT =
  "You ended without a reply anyone can see: your thinking is never shown. Write your reply now as plain text.";
/** The same, when the turn's only answer was a chart, visual or file with no words beside it. */
export const CAPTION_PROMPT =
  "What you posted is in the chat with no words beside it. Say in one line what it shows.";

export const normalized = (text: string) => text.trim().replace(/\s+/g, " ");
// Only case, spacing and the closing ? or . differ: "$1.00?" and "$100." stay different.
const comparable = (text: string) =>
  normalized(text)
    .toLowerCase()
    .replace(/[?.]+$/u, "")
    .trimEnd();
// Words that carry a sentence's meaning: three letters or more, or any with a digit.
const meaningful = (text: string) =>
  new Set(
    normalized(text)
      .toLowerCase()
      .split(/[\s,;:!?()"“”]+/u)
      .map((word) => word.replace(/^[.'’]+|[.'’]+$/gu, ""))
      .filter((word) => word.length >= 3 || /\d/.test(word)),
  );
/** Most of what the sentence says, the question already says: a restatement, not news. */
const restates = (sentence: string, earlier: ReadonlySet<string>) => {
  const words = [...meaningful(sentence)];
  return (
    words.length >= 3 && words.filter((word) => earlier.has(word)).length / words.length >= 0.6
  );
};
// Odd entries are the separators, kept so a shortened text reads as it was written.
const SENTENCE_BREAK = /((?<=[.?!])[ \t]+|\n+)/;
const sentencesOf = (text: string) =>
  text.split(SENTENCE_BREAK).filter((part, index) => index % 2 === 0 && part.trim() !== "");
// The eval grader still uses segment-level comparison for its historical status-inclusive view.
export const repeats = (text: string, said: string) => {
  const earlier = new Set(sentencesOf(said).map(comparable));
  const parts = sentencesOf(text);
  const length = (list: ReadonlyArray<string>) => list.reduce((sum, one) => sum + one.length, 0);
  const repeated = length(parts.filter((part) => earlier.has(comparable(part))));
  return parts.length > 0 && repeated >= 0.8 * length(parts);
};
export function uniqueParagraphs(text: string): string {
  const seen = new Set<string>();
  const parts = text.split(/(\r?\n(?:[ \t]*\r?\n)+)/);
  const kept: Array<string> = [];
  let fence: string | undefined;
  for (let index = 0; index < parts.length; index += 2) {
    const part = parts[index]!;
    // Blank lines inside code fences do not separate prose paragraphs.
    let code = fence !== undefined;
    for (const [, marker, tail] of part.matchAll(/^ {0,3}(`{3,}|~{3,})(.*)$/gm)) {
      if (fence === undefined) {
        if (marker![0] === "`" && tail!.includes("`")) continue;
        fence = marker;
      } else if (marker![0] === fence[0] && marker!.length >= fence.length && tail!.trim() === "") {
        fence = undefined;
      }
      code = true;
    }
    const key = normalized(part);
    if (!code && (key === "" || seen.has(key))) continue;
    if (!code) seen.add(key);
    if (kept.length > 0) kept.push(parts[index - 1]!);
    kept.push(part);
  }
  return kept.join("");
}

/** A reply less the sentences that repeat or restate a card's question, which the card asks. */
export const withoutAsked = (text: string, questions: ReadonlyArray<string>) => {
  const wanted = new Set(questions.map(comparable).filter((one) => one !== ""));
  if (wanted.size === 0) return text;
  const earlier = questions.map(meaningful);
  const parts = text.split(SENTENCE_BREAK);
  const kept: Array<string> = [];
  let dropped = false;
  // The widest break since the last kept sentence: a dropped one never joins two lines.
  let gap = "";
  for (let index = 0; index < parts.length; index += 2) {
    const sentence = parts[index]!;
    const before = parts[index - 1] ?? "";
    if (before.split("\n").length >= gap.split("\n").length) gap = before;
    if (wanted.has(comparable(sentence)) || earlier.some((words) => restates(sentence, words)))
      dropped = true;
    else if (sentence.trim() !== "") {
      kept.push(`${kept.length === 0 ? "" : gap}${sentence}`);
      gap = "";
    }
  }
  return dropped ? kept.join("").trim() : text;
};

/** What follows a segment in its run. */
export type SegmentNext = "ask" | "tool" | "text" | "end";
export type SegmentClass = "post" | "note" | "empty";

const isStructured = (text: string) =>
  text.length > NOTE_MAX_CHARS ||
  /\n[ \t]*\n/.test(text) ||
  /^[ \t]*(?:[-*+]|\d+[.)])[ \t]/m.test(text) ||
  text.includes("```");

/**
 * Plain code decides what a segment is, so a model can't misroute it. Long or structured text
 * is content wherever it sits. Short text before a tool is status, except before a person's question card.
 */
export function classifySegment(
  text: string,
  next: SegmentNext | null,
  startedByPerson = false,
): SegmentClass | null {
  const trimmed = text.trim();
  if (trimmed === "") return "empty";
  if (isStructured(trimmed)) return "post";
  // Unknown yet: a short segment waits for the next item or the run's end.
  if (next === null) return null;
  return next === "tool" || (next === "ask" && !startedByPerson) ? "note" : "post";
}

export function cutLabel(text: string): string {
  const line = text.trim().split("\n")[0]?.trim() ?? "";
  const chars = Array.from(line);
  return chars.length <= LABEL_MAX_CHARS
    ? line
    : `${chars.slice(0, LABEL_MAX_CHARS - 1).join("")}…`;
}

const TOOL_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
  "subagent",
]);
export const isToolItem = (item: OrchestrationV2TurnItem) => TOOL_TYPES.has(item.type);

const ASK_TOOL = /(?:^|__|\.)kin_ask$/;
const SKIP_TOOL = /(?:^|__|\.)kin_skip$/;
export const replyNextForTool = (name: string): "ask" | "tool" | "end" =>
  SKIP_TOOL.test(name) ? "end" : ASK_TOOL.test(name) ? "ask" : "tool";
export const toolNext = (item: OrchestrationV2TurnItem) =>
  replyNextForTool(item.type === "dynamic_tool" ? (item.toolName ?? "") : "");

// The presence line's only words, as a colleague would say them: fixed text, never tool
// arguments or model text, and never a tool's name or how Kin works inside.
export const PHASE_LABELS = {
  queued: "Finishing something else",
  held: "Waiting until tomorrow",
  preparing: "Catching up",
  thinking: "Thinking",
  writing: "Writing a reply",
  tool: "Working",
  attachments: "Looking at what you sent",
  bills: "Reading bills",
} as const;
// Null leaves the line as it was: the call is bookkeeping, not work the owner waits on.
const TOOL_LABELS: ReadonlyArray<readonly [RegExp, string | null]> = [
  [/(?:^|__|\.)(?:memory_search|memory_read|Read|Grep|Glob)$/, "Checking my notes"],
  [/(?:^|__|\.)memory_\w+$/, "Making a note"],
  [/(?:^|__|\.)kin_defer$/, "Setting a reminder"],
  [/(?:^|__|\.)kin_leads$/, "Checking who handles this"],
  [/(?:^|__|\.)kin_computer$/, "Checking Avalon Flow's computer"],
  [/(?:^|__|\.)people_read$/, "Checking who's on the team"],
  [/(?:^|__|\.)people_update$/, "Updating a profile"],
  [/(?:^|__|\.)away_set$/, "Noting when you're away"],
  [/(?:^|__|\.)kin_hand_off$/, "Passing this on"],
  [/(?:^|__|\.)team_(?:open|say)$/, "Talking it over with the team"],
  [/(?:^|__|\.)kin_take_private$/, "Answering you directly"],
  [/(?:^|__|\.)kin_relay$/, "Passing this on"],
  [/(?:^|__|\.)people_read$/, "Checking who's on the team"],
  [/(?:^|__|\.)pulse_read$/, "Checking what needs attention"],
  [/(?:^|__|\.)pulse_handle$/, null],
  [/(?:^|__|\.)pulse_nudge$/, "Nudging a teammate"],
  [ASK_TOOL, "Writing a question"],
  [/(?:^|__|\.)money_propose$/, "Preparing a money card"],
  [/(?:^|__|\.)kin_ask_close$/, "Closing a question"],
  [/(?:^|__|\.)message_withdraw$/, "Taking back a message"],
  [/(?:^|__|\.)message_replace$/, "Updating a message"],
  [/(?:^|__|\.)kin_ask_person$/, "Asking a teammate"],
  [/(?:^|__|\.)agent_update$/, "Updating an agent"],
  [/(?:^|__|\.)kin_chart$/, "Drawing a chart"],
  [/(?:^|__|\.)kin_visual$/, "Putting a visual together"],
  [/(?:^|__|\.)kin_picture$/, "Making a picture"],
  [/(?:^|__|\.)kin_schedule$/, "Setting up a schedule"],
  [/(?:^|__|\.)kin_cancel$/, "Cancelling it"],
  [/(?:^|__|\.)kin_github_review$/, "Reviewing a pull request"],
  [/(?:^|__|\.)kin_github_diff$/, "Reading a pull request"],
  [/(?:^|__|\.)kin_github_read$/, "Reading a repository"],
  [/(?:^|__|\.)kin_github_review_ask$/, "Starting a pull request review"],
  [/(?:^|__|\.)kin_github_link$/, "Linking GitHub to Work"],
  [/(?:^|__|\.)kin_github_watch$/, "Checking which repos Avalon Flow watches"],
  [/(?:^|__|\.)kin_github_\w+$/, "Checking GitHub"],
  [/(?:^|__|\.)kin_chat_read$/, "Reading the chat"],
  [/(?:^|__|\.)kin_chat_post$/, "Writing"],
  [/(?:^|__|\.)(?:kin_react|kin_journal|kin_send|kin_skip)$/, null],
  [
    /(?:^|__|\.)(?:records_query|record_get|client_read|pipeline_read|deal_stages|dates_query)$/,
    "Reading records",
  ],
  [/(?:^|__|\.)record_create$/, "Adding a record"],
  [/(?:^|__|\.)record_comment$/, "Commenting on a record"],
  [/(?:^|__|\.)record_\w+$/, "Updating a record"],
  [/(?:^|__|\.)touch_log$/, "Logging a contact"],
  [/(?:^|__|\.)project_note$/, "Noting it on the project"],
  [/(?:^|__|\.)list_define$/, "Setting up a list"],
  [/(?:^|__|\.)payment_record$/, "Recording a payment"],
  [/(?:^|__|\.)number_record$/, "Recording a number"],
  [/(?:^|__|\.)numbers_(?:read|watch)$/, "Checking the numbers"],
  [/(?:^|__|\.)money_\w+$/, "Checking the money"],
  [/(?:^|__|\.)budget_set$/, "Setting a budget"],
  [/(?:^|__|\.)company_\w+$/, "Reading the company profile"],
  [/(?:^|__|\.)(?:doc_create|kin_document)$/, "Making a doc"],
  [/(?:^|__|\.)(?:doc_read|doc_history)$/, "Reading a doc"],
  [/(?:^|__|\.)docs_search$/, "Searching docs"],
  [/(?:^|__|\.)doc_\w+$/, "Editing a doc"],
  [/(?:^|__|\.)mail_rule$/, "Suggesting a mail rule"],
  [/(?:^|__|\.)bills_add$/, "Adding a bill"],
  [/(?:^|__|\.)bills_list$/, "Checking the bill batch"],
  [/(?:^|__|\.)bill_set$/, "Updating bills"],
  [/(?:^|__|\.)bill_recut$/, "Sending a photo back to be cut"],
  [/(?:^|__|\.)bill_read$/, "Reading bills"],
  [/(?:^|__|\.)bill_cut$/, "Splitting a page of bills"],
  [/(?:^|__|\.)statement_\w+$/, "Reading a statement"],
  [/(?:^|__|\.)kin_recipes$/, "Checking how files are made"],
  [/(?:^|__|\.)kin_recipe_undo$/, "Undoing a change"],
  [/(?:^|__|\.)kin_issue$/, "Issuing an invoice"],
  [/(?:^|__|\.)kin_receipt$/, "Making a receipt"],
  [/(?:^|__|\.)web_page$/, "Reading a web page"],
  [/(?:^|__|\.)social_draft$/, "Drafting a post"],
  [/(?:^|__|\.)(?:social_week|social_pack)$/, "Putting posts together"],
  [/(?:^|__|\.)social_\w+$/, "Checking social posts"],
  [/(?:^|__|\.)kin_connection_tools$/, "Checking connected apps"],
  [/(?:^|__|\.)kin_connection_offer$/, "Asking you to connect an app"],
  [/(?:^|__|\.)kin_connection_note$/, "Noting what an account is for"],
];
// A connected app's call reads by what it touches: its tool name picks the words, never shows.
const CONNECTION_LABELS: ReadonlyArray<readonly [RegExp, string]> = [
  [/^(?:mail_send|mail_reply)$/, "Writing an email"],
  [/^mail_/, "Reading mail"],
  [/^calendar_/, "Checking the calendar"],
];
const TYPE_LABELS: Partial<Record<OrchestrationV2TurnItem["type"], string>> = {
  file_search: "Checking my notes",
  command_execution: "Working in a terminal",
  file_change: "Editing files",
  web_search: "Searching the web",
};
const CONNECTION_CALL = /(?:^|__|\.)kin_connection_call$/;
const connectionLabel = (input: unknown) => {
  const tool =
    typeof input === "object" && input !== null && "tool" in input && typeof input.tool === "string"
      ? input.tool
      : "";
  return CONNECTION_LABELS.find(([pattern]) => pattern.test(tool))?.[1] ?? "Using a connected app";
};
export function toolLabel(item: OrchestrationV2TurnItem): string | null {
  const byType = TYPE_LABELS[item.type];
  if (byType !== undefined) return byType;
  const name = item.type === "dynamic_tool" ? (item.toolName ?? "") : (item.title ?? "");
  if (item.type === "dynamic_tool" && CONNECTION_CALL.test(name))
    return connectionLabel(item.input);
  return listedToolLabel(name);
}

export function toolNameLabel(name: string): string | null {
  return CONNECTION_CALL.test(name) ? connectionLabel(undefined) : listedToolLabel(name);
}

function listedToolLabel(name: string): string | null {
  const found = TOOL_LABELS.find(([pattern]) => pattern.test(name));
  return found === undefined ? PHASE_LABELS.tool : found[1];
}
