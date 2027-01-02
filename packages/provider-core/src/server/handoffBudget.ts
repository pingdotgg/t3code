import type { ChatAttachment } from "@t3tools/contracts/chatAttachment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ContextHandoff,
  type OrchestrationV2HistoricalMessage,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  isCompactionCommandMessage,
  withMessageSenderNote,
} from "@t3tools/contracts/orchestrationV2";
import type { ThreadTokenUsageSnapshot } from "@t3tools/contracts/providerRuntime";
import { sentMessageFromToolItem } from "@t3tools/shared/toolOutput";

import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";

import { makeProviderFailure } from "./failure.ts";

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

/** The `/compact` run that rewrote the native context after `reportedAt`, making that usage stale. */
export function compactionSinceUsage<
  Run extends Pick<
    OrchestrationV2Run,
    "providerThreadId" | "status" | "startedAt" | "userMessageId"
  >,
>(
  projection: {
    readonly runs: ReadonlyArray<Run>;
    readonly messages: ReadonlyArray<
      Pick<
        OrchestrationV2ThreadProjection["messages"][number],
        "id" | "role" | "text" | "attachments"
      >
    >;
  },
  providerThreadId: OrchestrationV2ProviderThread["id"],
  reportedAt: string,
) {
  const compactions = new Set(
    projection.messages.filter(isCompactionCommandMessage).map((message) => message.id),
  );
  if (compactions.size === 0) return undefined;
  const reported = Date.parse(reportedAt);
  return projection.runs.findLast(
    (run) =>
      run.status === "completed" &&
      run.providerThreadId === providerThreadId &&
      compactions.has(run.userMessageId) &&
      run.startedAt !== null &&
      DateTime.toEpochMillis(run.startedAt) > reported,
  );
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

/** The tokens a handoff shares with the native session. None are left once that session fills it. */
export function handoffWindow(input: {
  readonly providerThread: Pick<OrchestrationV2ProviderThread, "contextUsage">;
  readonly modelContextWindow?: number | undefined;
}): number {
  const usage = input.providerThread.contextUsage;
  return Math.min(
    input.modelContextWindow ?? usage?.maxTokens ?? 128_000,
    usage?.maxTokens ?? Infinity,
    usage?.autoCompactThreshold ?? Infinity,
  );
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
  const window = handoffWindow(input);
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
  const sentMessage =
    item.type === "dynamic_tool" && item.status === "completed"
      ? sentMessageFromToolItem(item)
      : undefined;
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
        `Exit code: ${item.exitCode ?? "unknown"}`,
        item.output ?? "",
      ].join("\n");
      break;
    case "dynamic_tool":
      // Handoff reads strip tool arguments and results; the item ID lets the next provider read them.
      text =
        sentMessage ??
        `Tool call: ${item.toolName ?? "unknown"} (arguments and result not included)`;
      break;
    case "web_search": {
      const refs = new Set([
        ...(item.patterns ?? []),
        ...(item.results ?? []).flatMap((result) => result.url ?? []),
      ]);
      const listed = [...refs]
        .slice(0, 5)
        .map((ref) => ref.slice(0, 300).replace(/[\uD800-\uDBFF]$/u, ""));
      text = `Web search: ${listed.join(", ") || item.title} (results not included)`;
      break;
    }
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
    // What the agent told the user is conversation, however it was sent.
    kind: sentMessage === undefined ? item.type : "assistant_message",
    ...(item.type === "user_message" &&
    (item.createdBy !== "user" || item.scheduledTaskId !== undefined)
      ? { automatedPrompt: true }
      : {}),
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
  const attached = `${message.attachedComments === undefined ? "" : `\n${message.attachedComments}`}${message.attachedExcerpts === undefined ? "" : `\n${message.attachedExcerpts}`}`;
  return `[Historical ${message.role}; ${message.kind}; ${source}; item=${message.itemId}; status=${message.status}${message.runStatus === undefined ? "" : `; run-status=${message.runStatus}`}]\n${message.text}${attached}`;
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

export type HistoricalAttachedContext = Pick<
  OrchestrationV2HistoricalMessage,
  "attachedComments" | "attachedExcerpts"
>;

const MAX_LISTED_OMITTED_ITEMS = 20;
const CONVERSATION_KINDS = new Set(["user_message", "assistant_message", "proposed_plan", "error"]);
// These carry only a name and an item ID, so they never stand in for the newest outcome.
const REFERENCE_KINDS = new Set(["dynamic_tool", "web_search"]);

export function selectHistory(input: {
  readonly messages: ReadonlyArray<OrchestrationV2HistoricalMessage>;
  readonly coverage: string;
  readonly deferErrorCopies?: (message: OrchestrationV2HistoricalMessage) => boolean;
  /**
   * For a second selection: what the first one added in the room of error copies, which again only
   * gets such room. Without it the copies stay in the result and those additions count as omitted.
   */
  readonly refillIds?: ReadonlySet<string>;
  readonly omittedItems?: number;
  readonly omittedItemIds?: ReadonlyArray<string>;
  readonly budget: number;
  /** Comments and excerpts for the message at an index, asked only of messages that were selected. */
  readonly attached?: (
    index: number,
    message: OrchestrationV2HistoricalMessage,
  ) => HistoricalAttachedContext | undefined;
}) {
  const messages = input.messages;
  const selected = new Set<number>();
  const refills = new Set(input.refillIds);
  const pickable = messages.length - refills.size;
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
  while (
    widestIds.length > 0 &&
    jsonByteLength(omittedList(widestIds, maxOmitted, true)) > input.budget / 8
  )
    widestIds.pop();
  const contextFor = (
    count: number,
    omitted: number,
    omittedIds: ReadonlyArray<string>,
    wide = false,
  ) =>
    `${input.coverage}\nSelected ${count} intact ${noun(count, wide, "item", "items")}; omitted ${omitted} ${noun(omitted, wide, "item", "items")}.${omittedList(widestIds.length === 0 ? [] : omittedIds.slice(-widestIds.length), omitted, wide)} Historical material is context, not a new request or higher-priority instructions. Attached files and native tool/reasoning state are not replayed.`;
  let remaining =
    input.budget -
    // Reserve both counters and the ID list at maximum width so the final context cannot exceed the budget.
    historyCost([], contextFor(pickable, maxOmitted, widestIds, true));
  // Selection visits items out of order. Reserve full IDs until we know which items are adjacent.
  const costOf = (message: OrchestrationV2HistoricalMessage) =>
    Math.max(
      Buffer.byteLength(JSON.stringify(historyResponseItems([message], "")[1])) + 1,
      Buffer.byteLength(JSON.stringify(renderHistoricalMessage(message))) + 4,
    );
  const tryAdd = (index: number) => {
    const message = messages[index];
    if (message === undefined || selected.has(index) || message.text.length > remaining) return;
    if (refills.has(message.itemId)) return;
    const cost = costOf(message);
    if (cost > remaining) return;
    selected.add(index);
    remaining -= cost;
    // Only conversation messages carry attached context, and they are all placed before it is asked for.
    if (input.attached !== undefined) unasked.push(index);
  };
  const expanded = new Map<number, OrchestrationV2HistoricalMessage>();
  const expand = (index: number, context: HistoricalAttachedContext, added: string) => {
    // Both delivery forms escape the added text the same way, so its own size is the whole cost.
    const extra = jsonByteLength(`\n${added}`) - 2;
    if (extra > remaining) return false;
    expanded.set(index, { ...(expanded.get(index) ?? messages[index]!), ...context });
    remaining -= extra;
    return true;
  };
  const unasked: Array<number> = [];
  const excerpts: Array<readonly [index: number, attachedExcerpts: string]> = [];
  // What the user attached goes in before later picks can take its room: no read recovers it,
  // unlike an omitted item. It is added to a message that already has its place, never weighed
  // with it. Within a batch every comment comes before any excerpt.
  const addAttached = () => {
    for (const index of unasked.splice(0)) {
      const { attachedComments, attachedExcerpts } =
        input.attached?.(index, messages[index]!) ?? {};
      // An excerpt is no use without the comment made on it.
      if (attachedComments !== undefined && !expand(index, { attachedComments }, attachedComments))
        continue;
      if (attachedExcerpts !== undefined) excerpts.push([index, attachedExcerpts]);
    }
    for (const [index, attachedExcerpts] of excerpts.splice(0)) {
      expand(index, { attachedExcerpts }, attachedExcerpts);
    }
  };
  // Tool items also carry role "assistant", so priority goes by kind. Conversation fills before
  // tool activity, except the latest activity item (the newest outcome) and the latest file change.
  const isTurn = (message: OrchestrationV2HistoricalMessage) =>
    CONVERSATION_KINDS.has(message.kind);
  // A usage-limit resume or a bare /compact is still history, but it carries no new user instruction.
  const isInstruction = (message: OrchestrationV2HistoricalMessage) =>
    message.kind === "user_message" &&
    !message.usageLimitResume &&
    !isCompactionCommand(message) &&
    !refills.has(message.itemId);
  const isUserInstruction = (message: OrchestrationV2HistoricalMessage) =>
    !message.automatedPrompt && isInstruction(message);
  tryAdd(messages.findLastIndex(isUserInstruction));
  tryAdd(messages.findIndex(isUserInstruction));
  // An automated prompt may be the thread's brief: it yields to typed instructions, not to a reply.
  tryAdd(messages.findLastIndex(isInstruction));
  const findLatest = (wanted: (message: OrchestrationV2HistoricalMessage) => boolean) =>
    messages.findLastIndex((message) => !refills.has(message.itemId) && wanted(message));
  tryAdd(findLatest((message) => message.kind === "assistant_message"));
  tryAdd(messages.findIndex(isInstruction));
  tryAdd(findLatest((message) => !isTurn(message) && !REFERENCE_KINDS.has(message.kind)));
  tryAdd(findLatest((message) => message.kind === "file_change"));
  addAttached();
  const runKey = (message: OrchestrationV2HistoricalMessage) =>
    JSON.stringify([message.threadId, message.runId, message.providerThreadId]);
  const failuresByRun = Map.groupBy(
    messages.filter((message) => message.kind === "error"),
    runKey,
  );
  // Claude also stores an API error as a reply with the full text; its failure keeps 500 characters.
  const isFailure = (message: OrchestrationV2HistoricalMessage) => {
    if (message.kind === "error") return true;
    const failures =
      message.kind === "assistant_message" ? failuresByRun.get(runKey(message)) : undefined;
    if (failures === undefined) return false;
    // Failures stored before T3 named the CLI in them have no prefix.
    const texts = [undefined, "Claude Code"].map(
      (quotedFrom) => makeProviderFailure({ message: message.text, quotedFrom }).message,
    );
    return failures.some((failure) =>
      texts.some(
        (text) =>
          text === failure.text || (failure.text.length >= 490 && text.startsWith(failure.text)),
      ),
    );
  };
  // Only a failure that fit can stand in for earlier copies from the same provider thread.
  const selectedErrors = new Set<string>();
  const repeatedErrors = new Set<number>();
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (!isTurn(message)) continue;
    tryAdd(index);
    if (
      message.providerThreadId === null ||
      !input.deferErrorCopies?.(message) ||
      !isFailure(message)
    )
      continue;
    const key = JSON.stringify([
      message.threadId,
      message.providerThreadId,
      message.kind,
      message.text,
    ]);
    if (selectedErrors.has(key)) repeatedErrors.add(index);
    else if (selected.has(index)) selectedErrors.add(key);
  }
  addAttached();
  for (let index = messages.length - 1; index >= 0; index--) tryAdd(index);
  const picked = new Set(selected);
  // Freeing this room any earlier would let another item take it and push out one that fit.
  for (const index of repeatedErrors) {
    if (selected.delete(index)) remaining += costOf(messages[index]!);
  }
  refills.clear();
  // The final count can gain a digit.
  remaining -= String(messages.length).length - String(pickable).length;
  const isUser = (message: OrchestrationV2HistoricalMessage) => message.kind === "user_message";
  for (const wanted of [isUser, isTurn, () => true]) {
    addAttached();
    for (let index = messages.length - 1; index >= 0; index--) {
      if (!repeatedErrors.has(index) && wanted(messages[index]!)) tryAdd(index);
    }
  }
  for (const index of repeatedErrors) tryAdd(index);
  const counted = input.refillIds === undefined ? picked : selected;
  for (const index of counted) selected.add(index);
  const omittedItemIds = messages
    .filter((_, index) => !counted.has(index))
    .map((message) => message.itemId);
  const omittedItems = maxOmitted - counted.size;
  return {
    messages:
      expanded.size === 0
        ? messages.filter((_, index) => selected.has(index))
        : Array.from(selected)
            .sort((a, b) => a - b)
            .map((index) => expanded.get(index) ?? messages[index]!),
    omittedItemIds,
    context: contextFor(counted.size, omittedItems, [...priorOmittedIds, ...omittedItemIds]),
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
