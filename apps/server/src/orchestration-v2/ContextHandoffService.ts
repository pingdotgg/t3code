import { graphemePrefix } from "@t3tools/shared/graphemes";
import { ProviderThreadId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2AppThread,
  type OrchestrationV2TurnItem,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2ThreadProjection,
  OrchestrationV2ContextHandoff,
} from "@t3tools/contracts/orchestrationV2";
import type {
  ElementContextDetails,
  KnownComposerContextRecord,
} from "@t3tools/contracts/composerContext";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { resolveAttachmentPath } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as HistoryReads from "../diagnostics/HistoryReads.ts";

import {
  DEFAULT_HANDOFF_TOKEN_CAP,
  handoffTokenCapConfig,
  handoffByteCap,
  handoffCoverage,
  type HistoricalAttachedContext,
  historicalMessage,
  limitCommandOutput,
  renderHistory,
  selectHistory,
} from "@t3tools/provider-core/server/handoffBudget";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  collectComposerContextReferences,
  formatComposerContextProviderPayload,
} from "@t3tools/shared/composerContextReferences";
import { createOrchestrationV2TurnItemVisibility } from "@t3tools/shared/orchestrationV2Timeline";
import { turnItemsSinceContextBoundary } from "./contextBoundary.ts";
import type {
  HandoffHistoryItem,
  ProjectionStoreV2Shape,
  ProviderSwitchHistoryItem,
} from "./ProjectionStore.ts";

export function isHandoffSourceRun(run: OrchestrationV2Run): boolean {
  return (
    run.status === "completed" ||
    run.status === "failed" ||
    run.status === "interrupted" ||
    // A queued request cancelled before it started never reached any provider.
    (run.status === "cancelled" && run.startedAt !== null)
  );
}

export class ContextHandoffPrepareError extends Schema.TaggedError<ContextHandoffPrepareError>()(
  "ContextHandoffPrepareError",
  {
    threadId: ThreadId,
    targetRunId: RunId,
    fromProviderThreadIds: Schema.Array(ProviderThreadId),
    toProviderThreadId: ProviderThreadId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Failed to prepare context handoff for run ${this.targetRunId} in thread ${this.threadId}.`;
  }
}

export const ContextHandoffServiceV2Error = Schema.Union([ContextHandoffPrepareError]);
export type ContextHandoffServiceV2Error = typeof ContextHandoffServiceV2Error.Type;

export interface ContextHandoffServiceV2Shape {
  readonly prepareLegacyImport: (input: {
    readonly threadId: ThreadId;
    readonly targetRunId: RunId;
    readonly toProviderThreadId: ProviderThreadId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
  readonly prepareForkDelta: (input: {
    readonly sourceThreadId: ThreadId;
    readonly targetThreadId: ThreadId;
    readonly targetRunId: RunId;
    readonly transferId: OrchestrationV2ContextHandoff["transferId"];
    readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly deltaItems: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
  readonly prepareProviderHandoff: (input: {
    readonly threadId: ThreadId;
    readonly targetRunId: RunId;
    readonly transferId: OrchestrationV2ContextHandoff["transferId"];
    readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly runs?: ReadonlyArray<OrchestrationV2Run>;
    readonly strategy: Extract<
      OrchestrationV2ContextHandoff["strategy"],
      "delta_since_target_last_seen" | "full_thread_summary"
    >;
    readonly items: ReadonlyArray<ProviderSwitchHistoryItem>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
  /** Parent activity after the fork point, prepended to a side chat's first provider turn. */
  readonly prepareSideChatContext: (input: {
    readonly threadId: ThreadId;
    readonly parentThreadId: ThreadId;
    readonly targetRunId: RunId;
    readonly transferId: NonNullable<OrchestrationV2ContextHandoff["transferId"]>;
    readonly toProviderThreadId: ProviderThreadId;
    readonly fromProviderInstanceId: ProviderInstanceId;
    readonly toProviderInstanceId: ProviderInstanceId;
    readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
    readonly parentItems: ReadonlyArray<string | OrchestrationV2TurnItem>;
    readonly createdAt: DateTime.Utc;
  }) => Effect.Effect<OrchestrationV2ContextHandoff, ContextHandoffServiceV2Error>;
}

export class ContextHandoffServiceV2 extends Context.Service<
  ContextHandoffServiceV2,
  ContextHandoffServiceV2Shape
>()("t3/orchestration-v2/ContextHandoffService/ContextHandoffServiceV2") {}

function compactText(text: string, maxLength = 240): string {
  const compacted = text.replace(/\s+/g, " ").trim();
  if (compacted.length <= maxLength) {
    return compacted;
  }
  return `${graphemePrefix(compacted, maxLength - 3)}...`;
}

export function visibleDeltaRunOrdinals(
  projection: { readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal">> },
  items: ReadonlyArray<Pick<OrchestrationV2TurnItem, "runId">>,
): OrchestrationV2ContextHandoff["coveredRunOrdinals"] {
  const ordinalByRunId = new Map(projection.runs.map((run) => [run.id, run.ordinal]));
  let from = Infinity;
  let to = -Infinity;
  for (const item of items) {
    const ordinal = item.runId === null ? undefined : ordinalByRunId.get(item.runId);
    if (ordinal === undefined) continue;
    from = Math.min(from, ordinal);
    to = Math.max(to, ordinal);
  }
  return from === Infinity ? { from: 1, to: 1 } : { from, to };
}

/** Drops rolled-back runs and cancelled queued messages, which are not part of the conversation. */
export function visibleConversationItems(
  projection: Pick<OrchestrationV2ThreadProjection, "runs" | "attempts">,
  items: ReadonlyArray<OrchestrationV2TurnItem>,
): ReadonlyArray<OrchestrationV2TurnItem> {
  const visible = createOrchestrationV2TurnItemVisibility({
    runs: projection.runs,
    attempts: projection.attempts,
    items,
  });
  return items.filter(visible);
}

type ForkHistoryStore = Pick<
  ProjectionStoreV2Shape,
  "getThreadRecords" | "getForkSourceRunIds" | "getBoundedHandoffItems"
>;
type ForkHistorySource = Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "attempts">;

/** Visible rows of `source`'s own runs through `throughRun` since its latest `/clear` boundary. */
const readOwnHistoryItems = Effect.fn("orchestrationV2.contextHandoff.readOwnHistoryItems")(
  function* (
    projectionStore: ForkHistoryStore,
    source: ForkHistorySource,
    throughRun: Pick<OrchestrationV2Run, "ordinal">,
    fork: OrchestrationV2AppThread,
  ) {
    const inheritedRunIds = new Set(yield* projectionStore.getForkSourceRunIds(fork.id));
    const throughRuns = source.runs
      .filter((run) => run.ordinal <= throughRun.ordinal && inheritedRunIds.has(run.id))
      .map((run) =>
        run.status === "rolled_back"
          ? {
              ...run,
              status: run.startedAt === null ? ("cancelled" as const) : ("completed" as const),
            }
          : run,
      );
    const items = yield* projectionStore.getBoundedHandoffItems(source.thread.id, [
      ...throughRuns.map((run) => run.id),
      ...(source.thread.historyOrigin === "v1_import" ? [null] : []),
    ]);
    const { boundary, turnItems } = turnItemsSinceContextBoundary({
      runs: throughRuns,
      turnItems: items.flatMap((item) => ("unread" in item ? [] : [item])),
    });
    const visible = new Set<HandoffHistoryItem>(
      visibleConversationItems({ runs: throughRuns, attempts: source.attempts }, turnItems),
    );
    const clearedRunIds = new Set(
      throughRuns.filter((run) => run.ordinal < boundary).map((run) => run.id),
    );
    return {
      // Tool rows are hidden only with their run, and no run here is rolled back.
      items: items.filter((item) =>
        "unread" in item
          ? item.runId === null
            ? boundary === 0
            : !clearedRunIds.has(item.runId)
          : visible.has(item),
      ),
      cleared: boundary > 0,
    };
  },
);

/** History `thread` inherited from its fork ancestors, oldest first. */
export const readInheritedHandoffItems = Effect.fn(
  "orchestrationV2.contextHandoff.readInheritedHandoffItems",
)(function* (projectionStore: ForkHistoryStore, thread: OrchestrationV2AppThread) {
  const segments: Array<ReadonlyArray<HandoffHistoryItem>> = [];
  const seen = new Set([thread.id]);
  let current = thread;
  while (current.forkedFrom?.type === "run" && !seen.has(current.forkedFrom.threadId)) {
    const { threadId, runId } = current.forkedFrom;
    seen.add(threadId);
    const source = yield* projectionStore
      .getThreadRecords(threadId, ["runs", "attempts"], {
        throughRunId: runId,
        supersededAttemptsOnly: true,
      })
      .pipe(Effect.catchTags({ ProjectionStoreThreadNotFoundError: () => Effect.succeed(null) }));
    const forkRun = source?.runs.find((run) => run.id === runId);
    if (source === null || forkRun === undefined) break;
    const own = yield* readOwnHistoryItems(projectionStore, source, forkRun, current);
    segments.unshift(own.items);
    if (own.cleared) break;
    current = source.thread;
  }
  return segments.flat();
});

/** What a portable fork from `throughRun` carries: inherited rows, then its thread's own. */
export const readForkHistoryItems = Effect.fn(
  "orchestrationV2.contextHandoff.readForkHistoryItems",
)(function* (
  projectionStore: ForkHistoryStore,
  throughRun: Pick<OrchestrationV2Run, "id" | "threadId" | "ordinal">,
  fork: OrchestrationV2AppThread,
) {
  const source = yield* projectionStore.getThreadRecords(
    throughRun.threadId,
    ["runs", "attempts"],
    { throughRunId: throughRun.id, supersededAttemptsOnly: true },
  );
  const own = yield* readOwnHistoryItems(projectionStore, source, throughRun, fork);
  const inherited = own.cleared
    ? []
    : yield* readInheritedHandoffItems(projectionStore, source.thread);
  return { runs: source.runs, items: [...inherited, ...own.items] };
});

function summarizeDeltaItem(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "user_message":
      return `- User: ${compactText(item.text)}`;
    case "assistant_message":
      return `- Assistant: ${compactText(item.text)}`;
    case "command_execution":
      return `- Command: ${compactText(item.input)}`;
    case "file_change":
      return `- File change: ${compactText(item.changes?.length ? item.changes.map((change) => change.path).join(", ") : item.fileName)}`;
    case "checkpoint":
      return `- Checkpoint: ${item.files.length} files`;
    case "handoff":
      return `- Handoff: ${compactText(item.summary ?? item.strategy)}`;
    default:
      return null;
  }
}

function makeForkDeltaSummary(input: {
  readonly sourceThreadId: ThreadId;
  readonly targetThreadId: ThreadId;
  readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
  readonly deltaItems: ReadonlyArray<OrchestrationV2TurnItem>;
}): string {
  const itemLines = input.deltaItems.flatMap((item) => {
    const line = summarizeDeltaItem(item);
    return line === null ? [] : [line];
  });
  return [
    "Merge-back context from forked conversation.",
    `Source thread: ${input.sourceThreadId}`,
    `Target thread: ${input.targetThreadId}`,
    `Covered fork runs: ${input.coveredRunOrdinals.from}-${input.coveredRunOrdinals.to}`,
    "",
    "Fork delta:",
    ...(itemLines.length === 0 ? ["- No user-visible delta items."] : itemLines),
  ].join("\n");
}

const SIDE_CHAT_CONTEXT_MAX_CHARS = 8_000;

const SIDE_CHAT_DIGEST_PAGE_SIZE = 32;

/** The item types `summarizeDeltaItem` renders, and the wakes `readAgentReports` does. */
const SIDE_CHAT_DIGEST_TYPES = [
  "user_message",
  "assistant_message",
  "command_execution",
  "file_change",
  "checkpoint",
  "handoff",
  "notification",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;

export interface SideChatDigestLine {
  readonly runId: RunId | null;
  readonly line: string;
}

/**
 * Lines for the saved reports of the agents a wake is about that `reported` lacks, newest first.
 * Delegated tasks go by task id: one in a linked environment has no child thread here.
 */
const readAgentReports = Effect.fn("orchestrationV2.contextHandoff.readAgentReports")(function* (
  projectionStore: Pick<ProjectionStoreV2Shape, "getThreadRecords">,
  threadId: ThreadId,
  wake: Extract<OrchestrationV2TurnItem, { readonly type: "notification" }>,
  reported: Set<string | null>,
) {
  const { source, threads = [] } = wake;
  // An update is a question or progress, not a report.
  if (wake.outcome === "updated" || source.kind === "system") return [];
  const delegated = source.kind === "delegated_task";
  const child = "childThreadId" in source && source.childThreadId ? [source.childThreadId] : [];
  const { subagents } = yield* projectionStore.getThreadRecords(
    threadId,
    ["subagents"],
    delegated
      ? { subagentIds: source.taskIds }
      : { subagentChildThreadIds: [...child, ...threads.map((thread) => thread.threadId)] },
  );
  const lines: Array<string> = [];
  for (const agent of subagents.toReversed()) {
    const key = delegated ? agent.id : agent.childThreadId;
    // A workflow saves only that it completed.
    if (agent.workflow !== undefined || !agent.result?.trim() || reported.has(key)) continue;
    reported.add(key);
    const thread = agent.remoteChild
      ? `${agent.remoteChild.threadId} (environmentId ${agent.remoteChild.environmentId})`
      : agent.childThreadId;
    lines.push(
      `- Background agent "${compactText(agent.title ?? agent.prompt, 80)}" [${agent.status}] in child thread ${thread}: ${compactText(agent.result)}`,
    );
  }
  return lines;
});

/**
 * Digest lines for the visible parent items of `runIds`, oldest first. Reads newest first and
 * stops once the lines fill the context cap, so parent history past the cap is never loaded.
 * `summarizedForkRunId` is a fork point whose history reaches the side chat without its wake.
 */
export const readSideChatDigest = Effect.fn("orchestrationV2.contextHandoff.readSideChatDigest")(
  function* (
    projectionStore: Pick<ProjectionStoreV2Shape, "getTurnItemTail" | "getThreadRecords">,
    source: ForkHistorySource,
    runIds: ReadonlyArray<RunId | null>,
    summarizedForkRunId?: RunId,
  ) {
    const lines: Array<SideChatDigestLine> = [];
    const reported = new Set<string | null>();
    let size = 0;
    const forkWake = summarizedForkRunId === undefined ? [] : [summarizedForkRunId];
    for (const selection of [
      { runIds, types: SIDE_CHAT_DIGEST_TYPES },
      { runIds: forkWake, types: ["notification"] as const },
    ]) {
      let before: Pick<OrchestrationV2TurnItem, "ordinal" | "id"> | undefined;
      while (true) {
        const page = yield* projectionStore.getTurnItemTail(source.thread.id, {
          ...selection,
          limit: SIDE_CHAT_DIGEST_PAGE_SIZE,
          before,
        });
        for (const item of visibleConversationItems(source, page)) {
          for (const line of item.type === "notification"
            ? yield* readAgentReports(projectionStore, source.thread.id, item, reported)
            : [summarizeDeltaItem(item)]) {
            if (line === null) continue;
            // A truncated line is a V8 slice that keeps the item's whole text alive. The copy lets
            // the page go, so large messages do not pile up across pages.
            lines.push({
              runId: item.runId,
              line: Buffer.from(line, "utf16le").toString("utf16le"),
            });
            size += line.length + 1;
            // The line that crosses the cap stays in, so the formatter still reports the truncation.
            if (size >= SIDE_CHAT_CONTEXT_MAX_CHARS) return lines.reverse();
          }
        }
        const oldest = page.at(-1);
        if (oldest === undefined || page.length < SIDE_CHAT_DIGEST_PAGE_SIZE) break;
        before = { ordinal: oldest.ordinal, id: oldest.id };
      }
    }
    return lines.reverse();
  },
);

/** Oldest first; raw parent items are summarized only until the context cap is reached. */
export function makeSideChatContext(input: {
  readonly parentThreadId: ThreadId;
  readonly digest: ReadonlyArray<string | OrchestrationV2TurnItem>;
}): string {
  const framing =
    "You are in a side chat beside the main thread. The main thread may still be running in the same worktree. Answer the user's questions; do not continue or redo the main thread's task.";
  const header = "Main thread activity since this side chat's starting point:";
  const truncated = "- Earlier items truncated.";
  const footer = `Use t3_thread_read on thread ${input.parentThreadId} to see the main thread's live state.`;
  const kept: Array<string> = [];
  let omitted = false;
  // The cap covers the whole block, so the fixed lines are reserved before any digest line.
  let remaining =
    SIDE_CHAT_CONTEXT_MAX_CHARS - [framing, "", header, truncated, "", footer].join("\n").length;
  for (let index = input.digest.length - 1; index >= 0; index--) {
    const item = input.digest[index]!;
    const line = typeof item === "string" ? item : summarizeDeltaItem(item);
    if (line === null) continue;
    if (line.length + 1 > remaining) {
      omitted = true;
      break;
    }
    kept.unshift(line);
    remaining -= line.length + 1;
  }
  return [
    framing,
    ...(kept.length === 0 ? [] : ["", header, ...(omitted ? [truncated] : []), ...kept]),
    "",
    footer,
  ].join("\n");
}

/** The summary that moves a thread to a fresh session of the same provider after its own was lost. */
export const isRecoverySummary = (handoff: OrchestrationV2ContextHandoff): boolean =>
  handoff.strategy === "full_thread_summary" &&
  handoff.fromProviderThreadIds.includes(handoff.toProviderThreadId);

/** Whether the session a turn ran in was lost since, so the current one never held it natively. */
export const ranInLostSession = (
  attempt: Pick<OrchestrationV2RunAttempt, "providerThreadId" | "nativeThreadId">,
  runOrdinal: number,
  currentNativeThreadId: string | null | undefined,
  handoffs: ReadonlyArray<OrchestrationV2ContextHandoff>,
): boolean =>
  (attempt.nativeThreadId === undefined || attempt.nativeThreadId !== currentNativeThreadId) &&
  handoffs.some(
    (handoff) =>
      handoff.toProviderThreadId === attempt.providerThreadId &&
      isRecoverySummary(handoff) &&
      handoff.coveredRunOrdinals.from <= runOrdinal &&
      handoff.coveredRunOrdinals.to >= runOrdinal,
  );

/** Side chat context is prepended to the provider prompt, never replayed as budgeted history. */
export const isSideChatContextHandoff = (handoff: OrchestrationV2ContextHandoff): boolean =>
  handoff.strategy === "manual_context" && handoff.transferId != null;

function makeLegacyImportSummary(items: ReadonlyArray<OrchestrationV2TurnItem>): string {
  const sections = items.flatMap((item) => {
    switch (item.type) {
      case "user_message":
        return [{ label: "User", body: item.text }];
      case "assistant_message":
        return [{ label: "Assistant", body: item.text }];
      default:
        return [];
    }
  });
  const header =
    "Imported conversation history from before this thread ran here. Use it as context; do not repeat it unless the user asks.";
  const maxChars = 32_000;
  const selected: Array<string> = [];
  let remaining = maxChars - header.length - 2;
  for (const section of sections.toReversed()) {
    if (remaining <= 0) break;
    const fullSection = `${section.label}:\n${section.body}`;
    if (fullSection.length <= remaining) {
      selected.unshift(fullSection);
      remaining -= fullSection.length + 2;
      continue;
    }

    const prefix = `${section.label}:\n... `;
    const bodyBudget = remaining - prefix.length;
    if (bodyBudget <= 0) break;

    const initialStart = section.body.length - bodyBudget;
    let bodyStart = Math.max(0, initialStart);
    if (
      bodyStart > 0 &&
      !/\s/.test(section.body[bodyStart - 1] ?? "") &&
      !/\s/.test(section.body[bodyStart] ?? "")
    ) {
      const nextWhitespace = section.body.slice(bodyStart).search(/\s/);
      if (nextWhitespace !== -1) {
        bodyStart += nextWhitespace;
      }
    }
    const codeUnitAtStart = section.body.charCodeAt(bodyStart);
    const codeUnitBeforeStart = section.body.charCodeAt(bodyStart - 1);
    if (
      codeUnitAtStart >= 0xdc00 &&
      codeUnitAtStart <= 0xdfff &&
      codeUnitBeforeStart >= 0xd800 &&
      codeUnitBeforeStart <= 0xdbff
    ) {
      bodyStart += 1;
    }
    const bodySuffix = section.body.slice(bodyStart).trimStart();
    if (bodySuffix.length > 0) selected.unshift(`${prefix}${bodySuffix}`);
    break;
  }
  return [header, ...selected].join("\n\n");
}

function escapeHandoffJson(value: Record<string, string>): string {
  return JSON.stringify(value)
    .replaceAll("&", "\\u0026")
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e");
}

function withContextSources(
  item: OrchestrationV2TurnItem,
  attachmentsDir: string,
): OrchestrationV2TurnItem {
  if (item.type !== "user_message" || (!item.context && item.attachments.length === 0)) return item;

  const referenced = new Set(
    collectComposerContextReferences(item.text)
      .filter((ref) => ref.kind === "response" || ref.kind === "thread")
      .map((ref) => `${ref.kind}:${ref.contextId}`),
  );

  const emitted = new Set<string>();
  let text = item.text;
  for (const record of item.context?.records ?? []) {
    const key = `${record.kind}:${record.contextId}`;
    if (!referenced.has(key) || emitted.has(key)) continue;
    if (record.kind === "response" && "citation" in record) {
      const { threadId, environmentId } = record.citation;
      const source = escapeHandoffJson({ threadId, environmentId, itemId: record.itemId });
      text += `\n[Reply ${record.contextId}: t3_thread_read(${source})]`;
      emitted.add(key);
    } else if (record.kind === "thread" && "threadId" in record) {
      const { threadId, environmentId } = record;
      const source = escapeHandoffJson({ threadId, environmentId });
      text += `\n[Thread ${record.contextId}: t3_thread_read(${source})]`;
      emitted.add(key);
    }
  }
  text += pastedTextSources(item, attachmentsDir);
  return text === item.text ? item : { ...item, text };
}

const ATTACHED_KINDS = {
  "review-comment": "Review comment",
  "preview-annotation": "Preview annotation",
  element: "Element",
  terminal: "Terminal",
} as const;

const withoutCapture = <Element extends ElementContextDetails>(element: Element): Element => ({
  ...element,
  htmlPreview: "",
  styles: "",
});

/**
 * What the user attached to a message and referenced in it: their comments and what they point at,
 * and apart from those the captured diffs, terminal text, HTML and styles, which share
 * `excerptChars` so one message cannot fill the history with them.
 */
export function attachedContext(
  item: OrchestrationV2TurnItem,
  excerptChars: number,
): HistoricalAttachedContext | undefined {
  if (item.type !== "user_message" || !item.context) return undefined;
  const referenced = new Set(
    collectComposerContextReferences(item.text).map((ref) => ref.contextId),
  );
  const comments: Array<string> = [];
  const excerpts: Array<string> = [];
  let room = excerptChars;
  for (const record of item.context.records) {
    if ("payload" in record || !(record.kind in ATTACHED_KINDS)) continue;
    if (!referenced.delete(record.contextId)) continue;
    const name = `${ATTACHED_KINDS[record.kind as keyof typeof ATTACHED_KINDS]} ${record.contextId}`;
    const comment = (stripped: KnownComposerContextRecord) =>
      comments.push(`[${name}]\n${formatComposerContextProviderPayload(stripped)}`);
    const excerpt = (label: string, text: string) => {
      if (room <= 0 || text.trim() === "") return;
      const kept =
        text.length <= room
          ? text
          : `${text.slice(0, room).replace(/[\uD800-\uDBFF]$/u, "")}\n[truncated]`;
      room -= kept.length;
      excerpts.push(`[${name} ${label}]\n${kept}`);
    };
    switch (record.kind) {
      case "review-comment":
        comment({ ...record, diff: "" });
        excerpt(record.fenceLanguage ?? "diff", record.diff);
        break;
      case "preview-annotation":
        comment({ ...record, elements: (record.elements ?? []).map(withoutCapture) });
        for (const [index, element] of (record.elements ?? []).entries()) {
          excerpt(`element ${index + 1} html`, element.htmlPreview);
          excerpt(`element ${index + 1} styles`, element.styles);
        }
        break;
      case "element":
        comment(withoutCapture(record));
        excerpt("html", record.htmlPreview);
        excerpt("styles", record.styles);
        break;
      case "terminal":
        excerpt(`${record.terminalLabel} lines ${record.lineStart}-${record.lineEnd}`, record.text);
        break;
    }
  }
  if (comments.length === 0 && excerpts.length === 0) return undefined;
  return {
    ...(comments.length === 0 ? {} : { attachedComments: comments.join("\n") }),
    ...(excerpts.length === 0 ? {} : { attachedExcerpts: excerpts.join("\n") }),
  };
}

const hasAttachedContext = (item: OrchestrationV2TurnItem) =>
  item.type === "user_message" &&
  item.context?.records.some((record) => record.kind in ATTACHED_KINDS) === true;

/** History without attached context passes nothing, so selecting it does what it always did. */
const attachedFrom = (
  commented: ReadonlyMap<string, OrchestrationV2TurnItem>,
  excerptChars: number,
): Pick<Parameters<typeof selectHistory>[0], "attached"> =>
  commented.size === 0
    ? {}
    : {
        attached: (_, message) => {
          const item = commented.get(message.itemId);
          return item === undefined ? undefined : attachedContext(item, excerptChars);
        },
      };

export function pastedTextSources(
  item: Extract<OrchestrationV2TurnItem, { type: "user_message" }>,
  attachmentsDir: string,
): string {
  let text = "";
  for (const attachment of item.attachments) {
    if (
      attachment.type !== "file" ||
      !("source" in attachment) ||
      attachment.source?._tag !== "pasted-text"
    )
      continue;
    const path = resolveAttachmentPath({ attachmentsDir, attachment });
    if (path !== null) text += `\n[Pasted text: ${escapeHandoffJson({ path })}]`;
  }
  return text;
}

const makeContextHandoffService = Effect.fn("orchestrationV2.ContextHandoffService.layer")(
  function* () {
    const { attachmentsDir } = yield* ServerConfig.ServerConfig;
    const observe = yield* HistoryReads.HistoryReads;
    const idAllocator = yield* IdAllocator.IdAllocatorV2;
    const historyBudget = handoffByteCap(
      yield* handoffTokenCapConfig.pipe(Effect.orElseSucceed(() => DEFAULT_HANDOFF_TOKEN_CAP)),
    );
    const excerptChars = Math.floor(historyBudget / 8);

    const prepareLegacyImport = Effect.fn("orchestrationV2.contextHandoff.prepareLegacyImport")(
      function* (input: {
        readonly threadId: ThreadId;
        readonly targetRunId: RunId;
        readonly toProviderThreadId: ProviderThreadId;
        readonly toProviderInstanceId: ProviderInstanceId;
        readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
        readonly createdAt: DateTime.Utc;
      }) {
        const handoffId = yield* idAllocator.allocate
          .contextHandoff({
            threadId: input.threadId,
            fromProviderInstanceId: ProviderInstanceId.make("legacy"),
            toProviderInstanceId: input.toProviderInstanceId,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ContextHandoffPrepareError({
                  threadId: input.threadId,
                  targetRunId: input.targetRunId,
                  fromProviderThreadIds: [],
                  toProviderThreadId: input.toProviderThreadId,
                  cause,
                }),
            ),
          );
        const coverage = handoffCoverage({ ...input, coveredRunOrdinals: { from: 1, to: 1 } });
        const commented = new Map<string, OrchestrationV2TurnItem>();
        const selected = selectHistory({
          messages: input.items.flatMap((item) => {
            const message = historicalMessage(limitCommandOutput(item));
            if (message === null) return [];
            if (hasAttachedContext(item)) commented.set(item.id, item);
            return [message];
          }),
          ...attachedFrom(commented, excerptChars),
          coverage,
          budget: historyBudget,
        });
        observe?.("handoff", input.items, selected.messages);
        return {
          id: handoffId,
          transferId: null,
          threadId: input.threadId,
          targetRunId: input.targetRunId,
          fromProviderThreadIds: [],
          toProviderThreadId: input.toProviderThreadId,
          coveredRunOrdinals: { from: 1, to: 1 },
          strategy: "manual_context",
          status: "ready",
          summaryMessageId: null,
          summaryText: makeLegacyImportSummary(input.items),
          history: {
            messages: selected.messages,
            coverage,
            omittedItems: selected.omittedItems,
            omittedItemIds: selected.omittedItemIds,
          },
          createdByProviderInstanceId: null,
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
        } satisfies OrchestrationV2ContextHandoff;
      },
    );

    const prepareForkDelta = Effect.fn("orchestrationV2.contextHandoff.prepareForkDelta")(
      function* (input: {
        readonly sourceThreadId: ThreadId;
        readonly targetThreadId: ThreadId;
        readonly targetRunId: RunId;
        readonly transferId: OrchestrationV2ContextHandoff["transferId"];
        readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
        readonly toProviderThreadId: ProviderThreadId;
        readonly fromProviderInstanceId: ProviderInstanceId;
        readonly toProviderInstanceId: ProviderInstanceId;
        readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
        readonly deltaItems: ReadonlyArray<OrchestrationV2TurnItem>;
        readonly createdAt: DateTime.Utc;
      }) {
        const handoffId = yield* idAllocator.allocate
          .contextHandoff({
            threadId: input.targetThreadId,
            fromProviderInstanceId: input.fromProviderInstanceId,
            toProviderInstanceId: input.toProviderInstanceId,
          })
          .pipe(
            Effect.mapError(
              (cause) =>
                new ContextHandoffPrepareError({
                  threadId: input.targetThreadId,
                  targetRunId: input.targetRunId,
                  fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
                  toProviderThreadId: input.toProviderThreadId,
                  cause,
                }),
            ),
          );
        const coverage = handoffCoverage({
          threadId: input.sourceThreadId,
          coveredRunOrdinals: input.coveredRunOrdinals,
          items: input.deltaItems,
        });
        const commented = new Map<string, OrchestrationV2TurnItem>();
        const selected = selectHistory({
          messages: input.deltaItems.flatMap((item) => {
            const message = historicalMessage(
              limitCommandOutput(withContextSources(item, attachmentsDir)),
            );
            if (message === null) return [];
            if (hasAttachedContext(item)) commented.set(item.id, item);
            return [message];
          }),
          ...attachedFrom(commented, excerptChars),
          coverage,
          budget: historyBudget,
        });
        observe?.("handoff", input.deltaItems, selected.messages);
        return {
          id: handoffId,
          transferId: input.transferId,
          threadId: input.targetThreadId,
          targetRunId: input.targetRunId,
          fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
          toProviderThreadId: input.toProviderThreadId,
          coveredRunOrdinals: input.coveredRunOrdinals,
          strategy: "fork_delta_summary",
          status: "ready",
          summaryMessageId: null,
          summaryText: makeForkDeltaSummary(input),
          history: {
            messages: selected.messages,
            coverage,
            omittedItems: selected.omittedItems,
            omittedItemIds: selected.omittedItemIds,
          },
          createdByProviderInstanceId: null,
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
        } satisfies OrchestrationV2ContextHandoff;
      },
    );

    const prepareProviderHandoff = Effect.fn(
      "orchestrationV2.contextHandoff.prepareProviderHandoff",
    )(function* (input: {
      readonly threadId: ThreadId;
      readonly targetRunId: RunId;
      readonly transferId: OrchestrationV2ContextHandoff["transferId"];
      readonly fromProviderThreadIds: ReadonlyArray<ProviderThreadId>;
      readonly toProviderThreadId: ProviderThreadId;
      readonly fromProviderInstanceId: ProviderInstanceId;
      readonly toProviderInstanceId: ProviderInstanceId;
      readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
      readonly runs?: ReadonlyArray<OrchestrationV2Run>;
      readonly strategy: Extract<
        OrchestrationV2ContextHandoff["strategy"],
        "delta_since_target_last_seen" | "full_thread_summary"
      >;
      readonly items: ReadonlyArray<ProviderSwitchHistoryItem>;
      readonly createdAt: DateTime.Utc;
    }) {
      const handoffId = yield* idAllocator.allocate
        .contextHandoff({
          threadId: input.threadId,
          fromProviderInstanceId: input.fromProviderInstanceId,
          toProviderInstanceId: input.toProviderInstanceId,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ContextHandoffPrepareError({
                threadId: input.threadId,
                targetRunId: input.targetRunId,
                fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
                toProviderThreadId: input.toProviderThreadId,
                cause,
              }),
          ),
        );
      const runsById = new Map(input.runs?.map((run) => [run.id, run]));
      const unread = input.items.filter((item) => "unread" in item);
      // Items come oldest first, so the last one of a run sets how far its unread rows reach.
      const omittedRuns = new Map(
        unread.flatMap((item) => (item.runId === null ? [] : [[item.runId, item.ordinal]])),
      );
      const coverage = handoffCoverage(input);
      const commented = new Map<string, OrchestrationV2TurnItem>();
      const selected = selectHistory({
        messages: input.items.flatMap((item) => {
          if ("skipped" in item || "unread" in item) return [];
          const message = historicalMessage(
            limitCommandOutput(withContextSources(item, attachmentsDir)),
          );
          if (message === null) return [];
          if (hasAttachedContext(item)) commented.set(item.id, item);
          const run = item.runId === null ? undefined : runsById.get(item.runId);
          if (!run) return [message];
          const request = item.type === "user_message" && item.messageId === run.userMessageId;
          // A manual resume records an empty user message. Keep the prior instruction in its slot.
          if (request && run.manualContinuationOfRunId !== undefined && item.text === "") return [];
          const usageLimitResume = request && run.usageLimitContinuationOfRunId !== undefined;
          return [
            {
              ...message,
              runStatus: run.status,
              ...(usageLimitResume ? { usageLimitResume: true } : {}),
            },
          ];
        }),
        ...attachedFrom(commented, excerptChars),
        coverage,
        omittedItems: unread.length,
        budget: historyBudget,
      });
      observe?.("handoff", input.items, selected.messages);
      return {
        id: handoffId,
        transferId: input.transferId,
        threadId: input.threadId,
        targetRunId: input.targetRunId,
        fromProviderThreadIds: Array.from(input.fromProviderThreadIds),
        toProviderThreadId: input.toProviderThreadId,
        coveredRunOrdinals: input.coveredRunOrdinals,
        strategy: input.strategy,
        status: "ready",
        summaryMessageId: null,
        summaryText: renderHistory(selected.messages, selected.context),
        history: {
          messages: selected.messages,
          coverage,
          omittedItems: selected.omittedItems,
          omittedItemIds: selected.omittedItemIds,
          ...(omittedRuns.size === 0
            ? {}
            : {
                omittedRuns: Array.from(omittedRuns, ([runId, throughOrdinal]) => ({
                  runId,
                  throughOrdinal,
                })),
              }),
        },
        createdByProviderInstanceId: null,
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      } satisfies OrchestrationV2ContextHandoff;
    });

    const prepareSideChatContext = Effect.fn(
      "orchestrationV2.contextHandoff.prepareSideChatContext",
    )(function* (input: Parameters<ContextHandoffServiceV2Shape["prepareSideChatContext"]>[0]) {
      const handoffId = yield* idAllocator.allocate
        .contextHandoff({
          threadId: input.threadId,
          fromProviderInstanceId: input.fromProviderInstanceId,
          toProviderInstanceId: input.toProviderInstanceId,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new ContextHandoffPrepareError({
                threadId: input.threadId,
                targetRunId: input.targetRunId,
                fromProviderThreadIds: [],
                toProviderThreadId: input.toProviderThreadId,
                cause,
              }),
          ),
        );
      return {
        id: handoffId,
        transferId: input.transferId,
        threadId: input.threadId,
        targetRunId: input.targetRunId,
        fromProviderThreadIds: [],
        toProviderThreadId: input.toProviderThreadId,
        coveredRunOrdinals: input.coveredRunOrdinals,
        strategy: "manual_context",
        status: "ready",
        summaryMessageId: null,
        summaryText: makeSideChatContext({
          parentThreadId: input.parentThreadId,
          digest: input.parentItems,
        }),
        createdByProviderInstanceId: null,
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      } satisfies OrchestrationV2ContextHandoff;
    });

    return ContextHandoffServiceV2.of({
      prepareLegacyImport,
      prepareForkDelta,
      prepareProviderHandoff,
      prepareSideChatContext,
    });
  },
);

export const layer = Layer.effect(ContextHandoffServiceV2, makeContextHandoffService());
