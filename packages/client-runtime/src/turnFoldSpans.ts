import { RunId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { mFallback, msg, part, plural, type M } from "gt-i18n";

import { isShortInterimNarration, isThinReply, MIN_ANSWER_LENGTH } from "./turnFoldReplies.ts";

type AssistantMessagePhase = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "assistant_message" }
>["phase"];

export type SpanFoldEntryKind =
  | "prompt"
  | "steer"
  | "break-wake"
  | "wake"
  | "assistant"
  | "pinned"
  | "compaction"
  | "other";

export interface SpanFoldEntryInput {
  readonly id: string;
  readonly runId: RunId | null;
  readonly createdAt: string;
  readonly endedAt: string;
  readonly kind: SpanFoldEntryKind;
  readonly assistant?: {
    readonly text: string;
    readonly phase?: AssistantMessagePhase;
    readonly hasAttachments?: boolean;
    readonly streaming?: boolean;
    readonly retainedWithinRun?: boolean;
    readonly questionContext?: boolean;
  };
  /** True when the entry's run is still running/unsettled, streaming, or actively stopped. */
  readonly runUnfoldable?: boolean;
  /** True when the entry's run failed and must remain unabsorbed. */
  readonly runFailed?: boolean;
}

export interface ResponseSpanFold {
  readonly runId: RunId;
  readonly anchorEntryId: string;
  readonly createdAt: string;
  readonly stepCount: number;
  readonly live: boolean;
  readonly label: string;
  readonly hiddenEntryIds: ReadonlySet<string>;
  readonly entryIds: ReadonlySet<string>;
  readonly answerEntryId: string | null;
  readonly retainedEntryIds: ReadonlySet<string>;
}

/**
 * Restart notices (`system`) and background shell completions (`command`, e.g. a dev server
 * stopping hours later) open a fresh span so they cannot fold an already-finished answer.
 */
export function notificationBreaksResponseSpan(
  item: Extract<OrchestrationV2TurnItem, { readonly type: "notification" }>,
): boolean {
  return item.source.kind === "system" || item.source.kind === "command";
}

export function formatSpanFoldLabel(
  input: {
    readonly stepCount: number;
    readonly duration: string | null;
    readonly live: boolean;
  },
  resolve: M = mFallback,
): string {
  const count = input.stepCount;
  if (input.live) {
    return resolve(
      msg`${plural(
        { count },
        {
          one: part`${{ count }} earlier step`,
          other: part`${{ count }} earlier steps`,
        },
      )}`,
    );
  }
  const { duration } = input;
  if (duration !== null) {
    return resolve(
      msg`${plural(
        { count },
        {
          one: part`Worked for ${{ duration }} · ${{ count }} step`,
          other: part`Worked for ${{ duration }} · ${{ count }} steps`,
        },
      )}`,
    );
  }
  return resolve(
    msg`${plural(
      { count },
      {
        one: part`Worked · ${{ count }} step`,
        other: part`Worked · ${{ count }} steps`,
      },
    )}`,
  );
}

function isBlankAssistantEntry(entry: SpanFoldEntryInput): boolean {
  const assistant = entry.assistant;
  if (assistant === undefined) return true;
  return (
    assistant.streaming !== true && assistant.hasAttachments !== true && !/\S/.test(assistant.text)
  );
}

function computeElapsedMs(startIso: string, endIso: string): number | null {
  const start = Date.parse(startIso);
  const end = Date.parse(endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, end - start);
}

function maxIsoTimestamp(left: string | null, right: string | null): string | null {
  if (left === null) return right;
  if (right === null) return left;
  const leftMs = Date.parse(left);
  const rightMs = Date.parse(right);
  if (!Number.isFinite(leftMs)) return right;
  if (!Number.isFinite(rightMs)) return left;
  return rightMs > leftMs ? right : left;
}

interface CandidateSpan {
  readonly entries: SpanFoldEntryInput[];
  readonly startBoundary: string | null;
  cutBySteerId: string | null;
}

/**
 * Collapses multi-run wake chains (e.g. delegated subagent loops and PR watches) under one
 * two-level disclosure while preserving `#47146`'s reply-retention guarantees. Single-run spans
 * produce no fold so per-run folding stays untouched.
 */
export function deriveResponseSpanFolds(input: {
  readonly entries: ReadonlyArray<SpanFoldEntryInput>;
  readonly threadHasLiveRun?: boolean;
  readonly resolve?: M;
}): ReadonlyMap<string, ResponseSpanFold> {
  const resolve = input.resolve ?? mFallback;
  const spans: CandidateSpan[] = [];
  let current: CandidateSpan = { entries: [], startBoundary: null, cutBySteerId: null };
  let hasTrailingBoundary = false;
  const flush = (nextBoundary: string | null) => {
    if (current.entries.length > 0) spans.push(current);
    current = { entries: [], startBoundary: nextBoundary, cutBySteerId: null };
  };

  for (const entry of input.entries) {
    if (entry.kind === "prompt" || entry.kind === "break-wake") {
      flush(entry.createdAt);
      hasTrailingBoundary = true;
      continue;
    }
    if (entry.kind === "steer") {
      if (current.entries.length > 0) current.cutBySteerId = entry.id;
      flush(entry.createdAt);
      hasTrailingBoundary = true;
      continue;
    }
    if (entry.runFailed) {
      flush(null);
      hasTrailingBoundary = true;
      continue;
    }
    hasTrailingBoundary = false;
    current.entries.push(entry);
  }
  flush(null);

  const foldsByAnchorEntryId = new Map<string, ResponseSpanFold>();
  for (const [spanIndex, span] of spans.entries()) {
    const firstLiveIndex = span.entries.findIndex(
      (entry) => entry.runUnfoldable === true || entry.assistant?.streaming === true,
    );
    const rawSettledEntries =
      firstLiveIndex < 0 ? span.entries : span.entries.slice(0, firstLiveIndex);
    if (rawSettledEntries.length === 0) continue;

    const isTrailingOpenSpan = spanIndex === spans.length - 1 && !hasTrailingBoundary;
    const hasLiveTail =
      firstLiveIndex >= 0 || (isTrailingOpenSpan && input.threadHasLiveRun === true);

    // Without a live run responding to them, trailing wake cards arrived after the last settled
    // step and must stay visible instead of being swallowed above the finished answer.
    let settledEnd = rawSettledEntries.length;
    if (!hasLiveTail) {
      while (settledEnd > 0 && rawSettledEntries[settledEnd - 1]!.kind === "wake") {
        settledEnd -= 1;
      }
    }
    const settledEntries =
      settledEnd === rawSettledEntries.length
        ? rawSettledEntries
        : rawSettledEntries.slice(0, settledEnd);
    if (settledEntries.length === 0) continue;

    const settledRunIds: RunId[] = [];
    const seenRunIds = new Set<RunId>();
    let seenNonWake = false;
    let hasWakeContinuation = false;
    for (const entry of settledEntries) {
      if (entry.kind === "wake") {
        if (seenNonWake) hasWakeContinuation = true;
        continue;
      }
      seenNonWake = true;
      if (entry.runId !== null && !seenRunIds.has(entry.runId)) {
        seenRunIds.add(entry.runId);
        settledRunIds.push(entry.runId);
      }
    }
    if (settledRunIds.length < 2 || !hasWakeContinuation) continue;

    const terminalReplyByRunId = new Map<RunId, SpanFoldEntryInput>();
    let lastNonBlankEntry: SpanFoldEntryInput | null = null;
    let lastNonBlankIndex = -1;
    let lastNonCommentaryEntry: SpanFoldEntryInput | null = null;
    let lastNonCommentaryIndex = -1;
    for (const [index, entry] of settledEntries.entries()) {
      if (entry.kind !== "assistant" || isBlankAssistantEntry(entry)) continue;
      lastNonBlankEntry = entry;
      lastNonBlankIndex = index;
      if (entry.assistant?.phase !== "commentary") {
        lastNonCommentaryEntry = entry;
        lastNonCommentaryIndex = index;
        if (entry.runId !== null) {
          terminalReplyByRunId.set(entry.runId, entry);
        }
      }
    }
    const answerEntry = lastNonCommentaryEntry ?? lastNonBlankEntry;
    const answerEntryIndex =
      lastNonCommentaryEntry !== null ? lastNonCommentaryIndex : lastNonBlankIndex;

    const retainedEntryIds = new Set<string>();
    let answerRunHasWithinRunRetention = false;
    for (const entry of settledEntries) {
      if (entry.kind !== "assistant" || entry.id === answerEntry?.id) continue;
      if (entry.assistant?.questionContext === true) {
        retainedEntryIds.add(entry.id);
      } else if (
        answerEntry !== null &&
        entry.runId !== null &&
        entry.runId === answerEntry.runId &&
        entry.assistant?.retainedWithinRun === true
      ) {
        retainedEntryIds.add(entry.id);
        answerRunHasWithinRunRetention = true;
      }
    }

    if (answerEntry !== null && !answerRunHasWithinRunRetention) {
      const answerText = answerEntry.assistant!.text.trim();
      if (isThinReply(answerText)) {
        for (let index = answerEntryIndex - 1; index >= 0; index -= 1) {
          const candidate = settledEntries[index]!;
          if (candidate.kind !== "assistant" || isBlankAssistantEntry(candidate)) continue;
          if (retainedEntryIds.has(candidate.id)) continue;
          if (answerEntry.runId !== null && candidate.runId === answerEntry.runId) continue;
          const isPriorRunTerminal =
            candidate.runId !== null &&
            terminalReplyByRunId.get(candidate.runId)?.id === candidate.id;
          if (!isPriorRunTerminal && candidate.assistant?.retainedWithinRun !== true) continue;
          if (candidate.assistant?.phase === "commentary") continue;
          const candidateText = candidate.assistant!.text.trim();
          if (
            candidateText.length >= MIN_ANSWER_LENGTH &&
            candidateText.length >= answerText.length * 1.5 &&
            !isShortInterimNarration(candidateText)
          ) {
            retainedEntryIds.add(candidate.id);
            break;
          }
        }
      }
    }

    const visibleCompactionId = settledEntries.findLast((entry) => entry.kind === "compaction")?.id;
    const hiddenEntryIds = new Set<string>();
    for (const entry of settledEntries) {
      if (
        entry.id === answerEntry?.id ||
        retainedEntryIds.has(entry.id) ||
        entry.kind === "pinned" ||
        entry.id === visibleCompactionId
      ) {
        continue;
      }
      hiddenEntryIds.add(entry.id);
    }
    const hidesNonCompaction = settledEntries.some(
      (entry) => hiddenEntryIds.has(entry.id) && entry.kind !== "compaction",
    );
    if (!hidesNonCompaction) continue;

    const firstEntry = settledEntries[0]!;
    const lastSettledRunId = settledRunIds.at(-1)!;
    const foldRunId =
      span.cutBySteerId !== null && firstLiveIndex < 0
        ? RunId.make(`span:${lastSettledRunId}:steer:${span.cutBySteerId}`)
        : RunId.make(`span:${lastSettledRunId}`);
    const createdAt = span.startBoundary ?? firstEntry.createdAt;
    const endAt = settledEntries.reduce<string | null>(
      (latest, entry) => maxIsoTimestamp(latest, entry.endedAt),
      null,
    );
    const elapsedMs = hasLiveTail || endAt === null ? null : computeElapsedMs(createdAt, endAt);
    const duration = elapsedMs !== null ? formatDuration(elapsedMs, resolve) : null;
    const label = formatSpanFoldLabel(
      { stepCount: settledRunIds.length, duration, live: hasLiveTail },
      resolve,
    );

    foldsByAnchorEntryId.set(firstEntry.id, {
      runId: foldRunId,
      anchorEntryId: firstEntry.id,
      createdAt,
      stepCount: settledRunIds.length,
      live: hasLiveTail,
      label,
      hiddenEntryIds,
      entryIds: new Set(settledEntries.map((entry) => entry.id)),
      answerEntryId: answerEntry?.id ?? null,
      retainedEntryIds,
    });
  }

  return foldsByAnchorEntryId;
}
