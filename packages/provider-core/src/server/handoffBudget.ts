import type {
  ChatAttachment,
  ModelSelection,
  OrchestrationV2ThreadProjection,
  ThreadTokenUsageSnapshot,
  OrchestrationV2ContextHandoff,
  OrchestrationV2HandoffBackgroundTask,
  OrchestrationV2HistoricalMessage,
  OrchestrationV2ProviderThread,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import {
  isCompactionCommandMessage,
  isOrchestrationV2WorkActive,
  withMessageSenderNote,
} from "@t3tools/contracts";

import * as Config from "effect/Config";

export const DEFAULT_HANDOFF_TOKEN_CAP = 16_000;
const HANDOFF_BYTE_CAP = 64_000;
export const handoffTokenCapConfig = Config.Int("T3CODE_CONTEXT_HANDOFF_TOKEN_CAP").pipe(
  Config.withDefault(DEFAULT_HANDOFF_TOKEN_CAP),
  Config.map((value) => Math.max(1_024, Math.min(HANDOFF_BYTE_CAP, value))),
);

// Only accepted roots with matching native identity count; row reuse must not revive old usage.
export function latestNativeContextUsage(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns" | "attempts" | "runs">,
  providerThread: OrchestrationV2ProviderThread,
) {
  const nativeId = providerThread.nativeThreadRef?.nativeId;
  if (nativeId === undefined) return undefined;
  const attempts = new Map(projection.attempts.map((attempt) => [attempt.id, attempt]));
  const runs = new Map(projection.runs.map((run) => [run.id, run]));
  let latest:
    | {
        usage: ThreadTokenUsageSnapshot;
        modelSelection: ModelSelection;
        reportedAt: string;
      }
    | undefined;
  for (const turn of projection.providerTurns) {
    if (
      turn.providerThreadId !== providerThread.id ||
      turn.runAttemptId === null ||
      !turn.tokenUsage
    )
      continue;
    const attempt = attempts.get(turn.runAttemptId);
    if (
      attempt?.nativeThreadId !== nativeId ||
      attempt.providerThreadId !== providerThread.id ||
      attempt.rootNodeId !== turn.nodeId
    )
      continue;
    const run = runs.get(attempt.runId);
    if (
      !run ||
      run.status === "rolled_back" ||
      (latest && latest.reportedAt >= turn.tokenUsage.updatedAt)
    )
      continue;
    latest = {
      usage: {
        usedTokens: turn.tokenUsage.usedTokens,
        ...(turn.tokenUsage.maxTokens != null && turn.tokenUsage.maxTokens > 0
          ? { maxTokens: turn.tokenUsage.maxTokens }
          : {}),
      },
      modelSelection: run.modelSelection,
      reportedAt: turn.tokenUsage.updatedAt,
    };
  }
  return latest;
}

/** Native occupancy survives selection changes; the previous model window and compaction threshold do not. */
export function contextUsageForHandoff(input: {
  readonly sameNativeThread: boolean;
  readonly sameSelection: boolean;
  readonly reuseTelemetry: boolean;
  readonly previousUsage: ThreadTokenUsageSnapshot | null | undefined;
  readonly knownModelWindow?: number | undefined;
}): ThreadTokenUsageSnapshot | null {
  if (!input.sameNativeThread || input.previousUsage == null) return null;
  if (input.sameSelection) return input.previousUsage;
  const reportedMax =
    input.previousUsage.maxTokens != null && input.previousUsage.maxTokens > 0
      ? input.previousUsage.maxTokens
      : undefined;
  const maxTokens = input.reuseTelemetry ? reportedMax : (input.knownModelWindow ?? reportedMax);
  return {
    usedTokens: input.previousUsage.usedTokens,
    ...(maxTokens === undefined ? {} : { maxTokens }),
  };
}

export function attachmentTokenAllowance(attachments: ReadonlyArray<ChatAttachment>): number {
  // Without image metadata, estimate 8k tokens; original-resolution/custom models may exceed this.
  // https://developers.openai.com/api/docs/guides/image-cost-calculator
  // https://platform.claude.com/docs/en/build-with-claude/vision
  return attachments.reduce(
    (sum, attachment) => sum + (attachment.type === "image" ? 8_192 : 4_096),
    0,
  );
}

// Stored history is mostly prose and tool output, about four UTF-8 bytes per token.
export function estimateTextTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text) / 4);
}

export function handoffByteCap(tokenCap: number): number {
  return Math.min(HANDOFF_BYTE_CAP, tokenCap * 4);
}

// One UTF-8 byte per remaining token keeps the native context window reservation pessimistic.
export function handoffBudget(input: {
  readonly tokenCap: number;
  readonly userText: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly nativeContextEstimate: number;
  readonly modelContextWindow?: number | undefined;
}): number {
  const usage = input.providerThread.contextUsage;
  const window = Math.min(
    input.modelContextWindow ?? usage?.maxTokens ?? 128_000,
    usage?.maxTokens ?? Infinity,
    usage?.autoCompactThreshold ?? Infinity,
  );
  const native = usage?.usedTokens ?? input.nativeContextEstimate;
  const current =
    Buffer.byteLength(JSON.stringify(input.userText)) + attachmentTokenAllowance(input.attachments);
  // A measured native session keeps compacting on its own, so it needs room for one turn, not a
  // quarter of its window. Small windows would otherwise reserve all of themselves for work.
  const workReserve = Math.min(
    Math.max(16_000, usage == null ? Math.ceil(window / 4) : 0),
    Math.ceil(window / 2),
  );
  return Math.max(
    0,
    Math.min(handoffByteCap(input.tokenCap), window - native - current - workReserve),
  );
}

export const HANDOFF_COMMAND_OUTPUT_CHARS = 2_000;

// Keep handed-off command evidence small so it cannot crowd out conversation; verdicts are at the tail.
export function limitCommandOutput(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (item.type !== "command_execution" || item.output === undefined) return item;
  if (item.output.length <= HANDOFF_COMMAND_OUTPUT_CHARS) return item;
  const tail = item.output.slice(-HANDOFF_COMMAND_OUTPUT_CHARS).replace(/^[\uDC00-\uDFFF]/u, "");
  return { ...item, output: `[truncated]\n${tail}` };
}

/** A bare /compact only asks the old provider to compact; it carries no user instruction. */
const isCompactionCommand = (message: OrchestrationV2HistoricalMessage): boolean =>
  message.compactionCommand ?? isCompactionCommandMessage(message);

export function historicalMessage(
  item: OrchestrationV2TurnItem,
): OrchestrationV2HistoricalMessage | null {
  let text: string;
  switch (item.type) {
    case "user_message":
      text = withMessageSenderNote(item, item.text);
      break;
    case "assistant_message":
      text = item.text;
      break;
    case "command_execution":
      text = [
        `Command: ${item.input}`,
        item.exitCode === undefined && isOrchestrationV2WorkActive(item.status)
          ? `Exit code: none yet (${item.status} when handed off)`
          : `Exit code: ${item.exitCode ?? "unknown"}`,
        item.output ?? "",
      ].join("\n");
      break;
    case "error":
      text = item.failure.message;
      break;
    case "run_interrupt_result":
      text = item.message;
      break;
    case "file_change":
      text = `File change: ${item.changes?.length ? item.changes.map((change) => change.path).join(", ") : item.fileName}`;
      break;
    case "proposed_plan":
      text = item.markdown;
      break;
    default:
      return null;
  }
  return {
    role: item.type === "user_message" ? "user" : "assistant",
    text,
    threadId: item.threadId,
    runId: item.runId,
    itemId: item.id,
    providerThreadId: item.providerThreadId,
    status: item.status,
    kind: item.type,
    // History drops attachments, so classify now; a /compact with files is an ordinary prompt.
    ...(item.type === "user_message" &&
    isCompactionCommandMessage({ role: "user", text: item.text })
      ? { compactionCommand: item.attachments.length === 0 }
      : {}),
  };
}

function renderHistoricalMessage(
  message: OrchestrationV2HistoricalMessage,
  previous?: OrchestrationV2HistoricalMessage,
): string {
  const sameRun =
    message.runId !== null &&
    previous?.runId === message.runId &&
    previous.threadId === message.threadId &&
    previous.providerThreadId === message.providerThreadId;
  const source = sameRun
    ? "same thread and run"
    : `thread=${message.threadId}; run=${message.runId ?? "imported"}; provider-thread=${message.providerThreadId ?? "none"}`;
  return `[Historical ${message.role}; ${message.kind}; ${source}; item=${message.itemId}; status=${message.status}${message.runStatus === undefined ? "" : `; run-status=${message.runStatus}`}]\n${message.text}`;
}

export function historyResponseItems(
  messages: ReadonlyArray<OrchestrationV2HistoricalMessage>,
  context: string,
) {
  return [
    { type: "message", role: "user", content: [{ type: "input_text", text: context }] },
    ...messages.map((message, index) => ({
      type: "message",
      role: message.role,
      content: [
        {
          type: message.role === "user" ? "input_text" : "output_text",
          text: renderHistoricalMessage(message, messages[index - 1]),
        },
      ],
    })),
  ];
}

export function renderHistory(
  messages: ReadonlyArray<OrchestrationV2HistoricalMessage>,
  context: string,
): string {
  return [
    context,
    ...messages.map((message, index) => renderHistoricalMessage(message, messages[index - 1])),
  ].join("\n\n");
}

const jsonByteLength = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

export function historyCost(
  messages: ReadonlyArray<OrchestrationV2HistoricalMessage>,
  context: string,
): number {
  return (
    Math.max(
      jsonByteLength(historyResponseItems(messages, context)),
      jsonByteLength(renderHistory(messages, context)),
    ) + 256
  );
}

const MAX_LISTED_OMITTED_ITEMS = 20;
const CONVERSATION_KINDS = new Set(["user_message", "assistant_message", "proposed_plan", "error"]);

const ACTIVE_BACKGROUND_TASKS_HEADING =
  "\nBackground work started earlier in this thread is still running and was not stopped by this handoff. T3 Code reports here when it ends. Still running:";
const SHORT_ACTIVE_BACKGROUND_TASKS_HEADING = "\nStill running in the background:";
const MAX_ACTIVE_BACKGROUND_TASKS_BYTES = 4_000;
const MAX_BACKGROUND_TASK_DESCRIPTION_CHARS = 200;
export const HANDOFF_BACKGROUND_OUTPUT_CHARS = 600;

// The size a string adds to a handoff, which historyCost measures as JSON.
const jsonTextBytes = (text: string) => jsonByteLength(text) - 2;

function truncateToJsonBytes(text: string, maxBytes: number): string {
  if (jsonTextBytes(text) <= maxBytes) return text;
  let end = Math.min(text.length, maxBytes - 3);
  while (end > 0 && jsonTextBytes(text.slice(0, end)) > maxBytes - 3) end -= 1;
  // Two characters are the separator before a description, which says nothing by itself.
  return end <= 2 ? "" : `${text.slice(0, end).toWellFormed()}…`;
}

const taskLabel = (task: OrchestrationV2HandoffBackgroundTask) =>
  `\n- [${task.kind}] task=${task.taskId}${task.itemId === undefined || task.itemId === task.taskId ? "" : ` item=${task.itemId}`}${task.pid === undefined ? "" : ` pid=${task.pid}`}`;

/** What the short heading and every task's kind and ID take, which selection reserves first. */
function activeBackgroundTaskIdentityBytes(
  tasks: ReadonlyArray<OrchestrationV2HandoffBackgroundTask>,
): number {
  return tasks.length === 0
    ? 0
    : Math.min(
        MAX_ACTIVE_BACKGROUND_TASKS_BYTES,
        jsonTextBytes(`${SHORT_ACTIVE_BACKGROUND_TASKS_HEADING}${tasks.map(taskLabel).join("")}`),
      );
}

/**
 * A provider-reported task has no history item to recover it from, so every task's kind and ID
 * are placed before anything else. Descriptions share half of the room that is left and output
 * tails the rest. A list with tasks is never empty: when not even one ID fits, the handoff goes
 * over budget and delivery refuses it instead of sending it without the list.
 */
function activeBackgroundTasksSection(
  tasks: ReadonlyArray<OrchestrationV2HandoffBackgroundTask>,
  maxBytes: number,
): string {
  if (tasks.length === 0) return "";
  const labels = tasks.map(taskLabel);
  const unlisted = (count: number) => `\n- ${count} more not listed.`;
  const heading =
    jsonTextBytes(`${ACTIVE_BACKGROUND_TASKS_HEADING}${labels.join("")}`) <= maxBytes
      ? ACTIVE_BACKGROUND_TASKS_HEADING
      : SHORT_ACTIVE_BACKGROUND_TASKS_HEADING;
  let room = maxBytes - jsonTextBytes(heading);
  let listed = 0;
  for (const label of labels) {
    const rest = listed + 1 < labels.length ? jsonTextBytes(unlisted(labels.length)) : 0;
    if (listed > 0 && jsonTextBytes(label) + rest > room) break;
    room -= jsonTextBytes(label);
    listed += 1;
  }
  if (listed < labels.length) room -= jsonTextBytes(unlisted(labels.length));
  room = Math.max(0, room);
  // Shortest first, so a short text leaves its unused share to the longer ones.
  const share = (
    entries: ReadonlyArray<{ readonly index: number; readonly text: string }>,
    fit: (text: string, maxBytes: number) => string,
  ) => {
    const fitted = new Map<number, string>();
    entries
      .filter((entry) => entry.text !== "")
      .toSorted((left, right) => left.text.length - right.text.length)
      .forEach((entry, position, sorted) => {
        const text = fit(entry.text, Math.floor(room / (sorted.length - position)));
        room -= jsonTextBytes(text);
        fitted.set(entry.index, text);
      });
    return fitted;
  };
  const listedTasks = tasks.slice(0, listed);
  const outputs = listedTasks.map((task, index) => ({
    index,
    text: (task.output ?? "").trim().slice(-HANDOFF_BACKGROUND_OUTPUT_CHARS).toWellFormed(),
  }));
  const roomForOutput = outputs.some((entry) => entry.text !== "") ? Math.floor(room / 2) : 0;
  room -= roomForOutput;
  const descriptions = share(
    listedTasks.map((task, index) => {
      const text = (task.description ?? "").replace(/\s+/gu, " ").trim();
      return {
        index,
        text:
          text.length > MAX_BACKGROUND_TASK_DESCRIPTION_CHARS
            ? `${text.slice(0, MAX_BACKGROUND_TASK_DESCRIPTION_CHARS - 1).toWellFormed()}…`
            : text,
      };
    }),
    (text, max) => truncateToJsonBytes(`: ${text}`, max),
  );
  room += roomForOutput;
  const outputPrefix = "\n  Output so far ends with: ";
  // The end of the output is the newest, so a tail that does not fit loses its start.
  const tails = share(outputs, (text, max) => {
    const line = (tail: string) => `${outputPrefix}${JSON.stringify(tail)}`;
    if (jsonTextBytes(line(text)) <= max) return line(text);
    let start = Math.max(1, text.length - max);
    while (start < text.length && jsonTextBytes(line(`…${text.slice(start)}`)) > max) start += 1;
    return start >= text.length ? "" : line(`…${text.slice(start).toWellFormed()}`);
  });
  return [
    heading,
    ...labels
      .slice(0, listed)
      .map((label, index) => `${label}${descriptions.get(index) ?? ""}${tails.get(index) ?? ""}`),
    listed < labels.length ? unlisted(labels.length - listed) : "",
  ].join("");
}

export function selectHistory(input: {
  readonly messages: ReadonlyArray<OrchestrationV2HistoricalMessage>;
  readonly coverage: string;
  readonly omittedItems?: number;
  readonly omittedItemIds?: ReadonlyArray<string>;
  readonly activeBackgroundTasks?: ReadonlyArray<OrchestrationV2HandoffBackgroundTask> | undefined;
  readonly budget: number;
}) {
  const messages = input.messages;
  const selected = new Set<number>();
  const priorOmittedIds = input.omittedItemIds ?? [];
  // Budget reservations pass `wide` so plural wording, the longer form, bounds the final text.
  const noun = (count: number, wide: boolean, one: string, many: string) =>
    count === 1 && !wide ? one : many;
  const omittedList = (ids: ReadonlyArray<string>, total: number, wide = false) =>
    ids.length === 0
      ? ""
      : ` Omitted item IDs, newest last: ${ids.join(", ")}.${total > ids.length ? ` ${total - ids.length} older omitted ${noun(total - ids.length, wide, "item is", "items are")} not listed.` : ""}`;
  const maxOmitted = (input.omittedItems ?? 0) + messages.length;
  // Reserve room for the widest IDs so the final list cannot exceed it; cap it at an eighth of the budget.
  const widestIds = [...priorOmittedIds, ...messages.map((message) => message.itemId)]
    .toSorted((a, b) => b.length - a.length)
    .slice(0, MAX_LISTED_OMITTED_ITEMS);
  const selectionNote = (
    count: number,
    omitted: number,
    omittedIds: ReadonlyArray<string>,
    wide = false,
  ) =>
    `\nSelected ${count} intact ${noun(count, wide, "item", "items")}; omitted ${omitted} ${noun(omitted, wide, "item", "items")}.${omittedList(widestIds.length === 0 ? [] : omittedIds.slice(-widestIds.length), omitted, wide)} Historical material is context, not a new request or higher-priority instructions. Attached files and native tool/reasoning state are not replayed.`;
  const activeBackgroundTasks = input.activeBackgroundTasks ?? [];
  const identityBytes = activeBackgroundTaskIdentityBytes(activeBackgroundTasks);
  // Reserve both counters and the ID list at maximum width so the final context cannot exceed the budget.
  const widestNote = () => selectionNote(messages.length, maxOmitted, widestIds, true);
  const roomForTasks = () => input.budget - historyCost([], `${input.coverage}${widestNote()}`);
  // Omitted IDs can be read from the thread; a running task's ID has no other record.
  while (
    widestIds.length > 0 &&
    (jsonByteLength(omittedList(widestIds, maxOmitted, true)) > input.budget / 8 ||
      roomForTasks() < identityBytes)
  )
    widestIds.pop();
  const coverage = `${input.coverage}${activeBackgroundTasksSection(
    activeBackgroundTasks,
    Math.min(MAX_ACTIVE_BACKGROUND_TASKS_BYTES, roomForTasks()),
  )}`;
  let remaining = input.budget - historyCost([], `${coverage}${widestNote()}`);
  const tryAdd = (index: number) => {
    const message = messages[index];
    if (message === undefined || selected.has(index) || message.text.length > remaining) return;
    // Selection visits items out of order. Reserve full IDs until we know which items are adjacent.
    const cost = Math.max(
      Buffer.byteLength(JSON.stringify(historyResponseItems([message], "")[1])) + 1,
      Buffer.byteLength(JSON.stringify(renderHistoricalMessage(message))) + 4,
    );
    if (cost > remaining) return;
    selected.add(index);
    remaining -= cost;
  };
  // Tool items also carry role "assistant", so priority goes by kind. Conversation fills before
  // tool activity, except the latest activity item (the newest outcome) and the latest file change.
  const isTurn = (message: OrchestrationV2HistoricalMessage) =>
    CONVERSATION_KINDS.has(message.kind);
  // A usage-limit resume or a bare /compact is still history, but it carries no new user instruction.
  const isInstruction = (message: OrchestrationV2HistoricalMessage) =>
    message.kind === "user_message" && !message.usageLimitResume && !isCompactionCommand(message);
  tryAdd(messages.findLastIndex(isInstruction));
  tryAdd(messages.findLastIndex((message) => message.kind === "assistant_message"));
  // Work that outlives the handoff: its item holds the command and its output so far. Other
  // running items belong to a turn the handoff ends, so they get no priority.
  const activeItemIds = new Set(activeBackgroundTasks.map((task) => task.itemId));
  for (let index = messages.length - 1; index >= 0; index--) {
    if (activeItemIds.has(messages[index]!.itemId)) tryAdd(index);
  }
  tryAdd(messages.findIndex(isInstruction));
  tryAdd(messages.findLastIndex((message) => !isTurn(message)));
  tryAdd(messages.findLastIndex((message) => message.kind === "file_change"));
  for (let index = messages.length - 1; index >= 0; index--) {
    if (isTurn(messages[index]!)) tryAdd(index);
  }
  for (let index = messages.length - 1; index >= 0; index--) tryAdd(index);
  const omittedItemIds = messages
    .filter((_, index) => !selected.has(index))
    .map((message) => message.itemId);
  const omittedItems = maxOmitted - selected.size;
  return {
    messages: messages.filter((_, index) => selected.has(index)),
    omittedItemIds,
    context: `${coverage}${selectionNote(selected.size, omittedItems, [...priorOmittedIds, ...omittedItemIds])}`,
    omittedItems,
  };
}

export function handoffCoverage(input: {
  readonly threadId: string;
  readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
  readonly items: ReadonlyArray<{ readonly id: string }>;
}): string {
  return [
    `Provider context handoff. Thread: ${input.threadId}. Covered app runs: ${input.coveredRunOrdinals.from}-${input.coveredRunOrdinals.to}.`,
    `Source item range: ${input.items.at(0)?.id ?? "none"} through ${input.items.at(-1)?.id ?? "none"}.`,
    `Recover an omitted item only when the request needs it, with t3_thread_read({threadId:"${input.threadId}",view:"activity",itemId:"<omitted item ID>",maxCharsPerItem:4000}); continue long text with textOffset=nextTextOffset until null. Items included below need no read. Run/item IDs identify historical activity; no foreign tool calls are replayed.`,
  ].join("\n");
}
