import type {
  OrchestrationV2ProviderTurn,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2TurnItem,
  RunAttemptId,
  RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

/** Rolling lookback window for keeping recent generation samples. */
const LIVE_TPS_WINDOW_MS = 3_000;
/** Minimum accumulated generation duration before emitting a live rate. */
const LIVE_TPS_MIN_ELAPSED_MS = 250;
/** Threshold after the last delta during which non-streaming/idle items still count as active. */
const LIVE_TPS_ACTIVE_THRESHOLD_MS = 1_200;
/** Grace window while a text item reports `streaming: true` (bridges server paragraph/code-fence buffering). */
const LIVE_TPS_STREAMING_HOLD_MS = 2_500;
/** Idle gap after which client-clock fallback always starts a fresh burst. */
const LIVE_TPS_CLIENT_BURST_GAP_MS = 2_500;

export type LiveTpsSource = "estimated" | "reported";

export interface LiveTpsSample {
  readonly timestampMs: number;
  readonly tokens: number;
  readonly durationMs: number;
  readonly source: LiveTpsSource;
}

export interface LiveTpsItemCounter {
  readonly length: number;
  readonly tokens: number;
  readonly updatedAtMs: number | null;
}

export interface LiveTpsSnapshot {
  readonly tps: number | null;
  readonly isStreaming: boolean;
  readonly totalTokens: number;
  readonly source: LiveTpsSource;
}

export interface LiveTpsTracker {
  readonly runId: RunId;
  readonly initialized: boolean;
  readonly startedAtMs: number;
  readonly lastDeltaAtMs: number | null;
  readonly lastClientDeltaAtMs: number | null;
  readonly lastReportedAtMs: number | null;
  readonly hasStreamingTextItem: boolean;
  readonly toolActivitySignature: string;
  readonly toolActivitySinceLastDelta: boolean;
  readonly itemCounters: ReadonlyMap<string, LiveTpsItemCounter>;
  readonly streamedTokens: number;
  readonly reportedOutputTokens: number;
  readonly totalTokens: number;
  readonly samples: ReadonlyArray<LiveTpsSample>;
  readonly smoothedTps: number | null;
}

export interface LiveTpsProjectionSlice {
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "activeAttemptId">>;
  readonly attempts: ReadonlyArray<
    Pick<OrchestrationV2RunAttempt, "id" | "runId" | "providerTurnId">
  >;
  readonly providerTurns: ReadonlyArray<
    Pick<OrchestrationV2ProviderTurn, "id" | "runAttemptId" | "tokenUsage" | "turnTokenUsage">
  >;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}

/**
 * Estimate output tokens for mixed ASCII/CJK text in linear time without tokenizer overhead.
 * CJK/kana/hangul/fullwidth characters typically map to ~1 token each, Latin/ASCII ~0.25 tokens/char.
 */
export function estimateTextTokens(text: string): number {
  let tokens = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (
      (code >= 0x3000 && code <= 0x9fff) ||
      (code >= 0xac00 && code <= 0xd7af) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      tokens += 1;
    } else if (code <= 0x7f) {
      tokens += 0.25;
    } else {
      tokens += 0.5;
    }
  }
  return tokens;
}

/**
 * Pick the newest actively executing run (`preparing`, `starting`, or `running`).
 * Paused (`waiting`), queued, or terminal runs return null so TPS never measures wait time.
 */
export function selectActiveProcessingRunId(
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "status">>,
): RunId | null {
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const run = runs[index];
    if (!run) continue;
    if (run.status === "preparing" || run.status === "starting" || run.status === "running") {
      return run.id;
    }
  }
  return null;
}

export function createLiveTpsTracker(runId: RunId, nowMs: number): LiveTpsTracker {
  return {
    runId,
    initialized: false,
    startedAtMs: nowMs,
    lastDeltaAtMs: null,
    lastClientDeltaAtMs: null,
    lastReportedAtMs: null,
    hasStreamingTextItem: false,
    toolActivitySignature: "",
    toolActivitySinceLastDelta: false,
    itemCounters: new Map(),
    streamedTokens: 0,
    reportedOutputTokens: 0,
    totalTokens: 0,
    samples: [],
    smoothedTps: null,
  };
}

function turnItemTokenText(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "assistant_message":
    case "reasoning":
      return item.text;
    case "proposed_plan":
      return item.markdown;
    default:
      return null;
  }
}

function isStreamingTextItem(item: OrchestrationV2TurnItem): boolean {
  switch (item.type) {
    case "assistant_message":
    case "reasoning":
    case "proposed_plan":
      return item.streaming;
    default:
      return false;
  }
}

function isToolTurnItem(item: OrchestrationV2TurnItem): boolean {
  switch (item.type) {
    case "command_execution":
    case "file_change":
    case "file_search":
    case "web_search":
    case "dynamic_tool":
    case "subagent":
      return true;
    default:
      return false;
  }
}

function dateTimeToMs(value: DateTime.Utc | null | undefined): number | null {
  if (value == null) return null;
  const ms = DateTime.toEpochMillis(value);
  return Number.isFinite(ms) ? ms : null;
}

interface MeasuredStreamedItems {
  readonly itemCounters: Map<string, LiveTpsItemCounter>;
  readonly baselineTokens: number;
  readonly positiveTokenDelta: number;
  readonly serverSamples: ReadonlyArray<{ readonly tokens: number; readonly durationMs: number }>;
  readonly untimedGrowthTokens: number;
  readonly hasUntimedAnchor: boolean;
  readonly hasStreamingTextItem: boolean;
  readonly toolActivitySignature: string;
  readonly countersChanged: boolean;
}

function measureStreamedItems(
  runId: RunId,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  previousCounters: ReadonlyMap<string, LiveTpsItemCounter>,
): MeasuredStreamedItems {
  const nextCounters = new Map<string, LiveTpsItemCounter>();
  let baselineTokens = 0;
  let positiveTokenDelta = 0;
  let untimedGrowthTokens = 0;
  let hasUntimedAnchor = false;
  let hasStreamingTextItem = false;
  let countersChanged = false;
  const serverSamples: Array<{ readonly tokens: number; readonly durationMs: number }> = [];
  const toolParts: Array<string> = [];

  for (const item of turnItems) {
    if (item.runId !== runId) continue;

    if (isToolTurnItem(item)) {
      toolParts.push(`${item.id}:${item.status}`);
      continue;
    }

    const text = turnItemTokenText(item);
    if (text === null) continue;

    if (isStreamingTextItem(item)) {
      hasStreamingTextItem = true;
    }

    const startedAtMs = dateTimeToMs(item.startedAt);
    const updatedAtMs = dateTimeToMs(item.updatedAt);
    const previous = previousCounters.get(item.id);
    let counter: LiveTpsItemCounter;
    if (previous !== undefined && text.length === previous.length) {
      counter = updatedAtMs === previous.updatedAtMs ? previous : { ...previous, updatedAtMs };
      if (counter !== previous) countersChanged = true;
    } else if (previous !== undefined && text.length > previous.length) {
      countersChanged = true;
      counter = {
        length: text.length,
        tokens: previous.tokens + estimateTextTokens(text.slice(previous.length)),
        updatedAtMs,
      };
    } else {
      countersChanged = true;
      counter = {
        length: text.length,
        tokens: estimateTextTokens(text),
        updatedAtMs,
      };
    }

    nextCounters.set(item.id, counter);
    baselineTokens += counter.tokens;

    const previousTokens = previous?.tokens ?? 0;
    const itemDelta = counter.tokens - previousTokens;
    if (itemDelta > 0) {
      positiveTokenDelta += itemDelta;
      if (previous === undefined) {
        // Server paragraph/turn buffering delivers a whole block with exact [startedAt, updatedAt].
        // Only trust initial span once it clears the warm-up floor; shorter first chunks anchor cleanly.
        const initialSpanMs =
          startedAtMs !== null && updatedAtMs !== null ? updatedAtMs - startedAtMs : 0;
        if (initialSpanMs >= LIVE_TPS_MIN_ELAPSED_MS) {
          serverSamples.push({ tokens: itemDelta, durationMs: initialSpanMs });
        } else {
          hasUntimedAnchor = true;
        }
      } else {
        const deltaSpanMs =
          previous.updatedAtMs !== null && updatedAtMs !== null
            ? updatedAtMs - previous.updatedAtMs
            : 0;
        if (deltaSpanMs > 0) {
          serverSamples.push({ tokens: itemDelta, durationMs: deltaSpanMs });
        } else {
          untimedGrowthTokens += itemDelta;
        }
      }
    }
  }

  if (nextCounters.size !== previousCounters.size) {
    countersChanged = true;
  }

  return {
    itemCounters: nextCounters,
    baselineTokens,
    positiveTokenDelta,
    serverSamples,
    untimedGrowthTokens,
    hasUntimedAnchor,
    hasStreamingTextItem,
    toolActivitySignature: toolParts.join("|"),
    countersChanged,
  };
}

function readReportedOutputTokens(runId: RunId, projection: LiveTpsProjectionSlice): number {
  const run = projection.runs.find((candidate) => candidate.id === runId);
  const attemptIds = new Set<RunAttemptId>();
  const providerTurnIds = new Set<string>();

  if (run?.activeAttemptId != null) {
    attemptIds.add(run.activeAttemptId);
  }
  for (const attempt of projection.attempts) {
    if (attempt.runId !== runId) continue;
    attemptIds.add(attempt.id);
    if (attempt.providerTurnId !== null) {
      providerTurnIds.add(attempt.providerTurnId);
    }
  }

  if (attemptIds.size === 0 && providerTurnIds.size === 0) {
    return 0;
  }

  let reported = 0;
  for (const turn of projection.providerTurns) {
    const matchesAttempt = turn.runAttemptId !== null && attemptIds.has(turn.runAttemptId);
    const matchesTurnId = providerTurnIds.has(turn.id);
    if (!matchesAttempt && !matchesTurnId) continue;
    const turnOutput = turn.turnTokenUsage?.outputTokens ?? 0;
    const liveOutput = turn.tokenUsage?.outputTokens ?? 0;
    reported += Math.max(turnOutput, liveOutput);
  }
  return reported;
}

function pruneSamples(
  samples: ReadonlyArray<LiveTpsSample>,
  nowMs: number,
  windowMs: number,
): ReadonlyArray<LiveTpsSample> {
  const cutoff = nowMs - windowMs;
  let dropCount = 0;
  while (dropCount < samples.length && samples[dropCount]!.timestampMs <= cutoff) {
    dropCount += 1;
  }
  const timePruned = dropCount === 0 ? samples : samples.slice(dropCount);

  // Also cap cumulative measured duration so a long earlier buffered block ages out once newer chunks fill the window.
  let durationSum = 0;
  let keepFrom = timePruned.length;
  for (let index = timePruned.length - 1; index >= 0; index -= 1) {
    const sample = timePruned[index]!;
    durationSum += sample.durationMs;
    keepFrom = index;
    if (durationSum >= LIVE_TPS_WINDOW_MS) {
      break;
    }
  }
  return keepFrom === 0 ? timePruned : timePruned.slice(keepFrom);
}

/**
 * Fold a thread projection snapshot into the tracker without side effects.
 * The first projection seeds a baseline so switching into an already-running thread never spikes.
 */
export function observeLiveTpsProjection(
  tracker: LiveTpsTracker,
  projection: LiveTpsProjectionSlice | null,
  nowMs: number,
): LiveTpsTracker {
  if (projection === null) return tracker;

  const measured = measureStreamedItems(tracker.runId, projection.turnItems, tracker.itemCounters);
  const rawReportedOutputTokens = readReportedOutputTokens(tracker.runId, projection);
  const nextReportedOutputTokens = Math.max(tracker.reportedOutputTokens, rawReportedOutputTokens);

  if (!tracker.initialized) {
    const initialTotal = Math.max(measured.baselineTokens, nextReportedOutputTokens);
    return {
      ...tracker,
      initialized: true,
      hasStreamingTextItem: measured.hasStreamingTextItem,
      toolActivitySignature: measured.toolActivitySignature,
      toolActivitySinceLastDelta: false,
      itemCounters: measured.itemCounters,
      streamedTokens: measured.baselineTokens,
      reportedOutputTokens: nextReportedOutputTokens,
      totalTokens: initialTotal,
    };
  }

  const toolChanged = measured.toolActivitySignature !== tracker.toolActivitySignature;
  const toolActivitySinceLastDelta = tracker.toolActivitySinceLastDelta || toolChanged;
  const nextStreamedTokens = tracker.streamedTokens + measured.positiveTokenDelta;
  const reportedDelta = nextReportedOutputTokens - tracker.reportedOutputTokens;
  const nextTotal = Math.max(tracker.totalTokens, nextStreamedTokens, nextReportedOutputTokens);

  const hasTextDelta = measured.positiveTokenDelta > 0;
  const hasReportedFallbackDelta = !hasTextDelta && nextStreamedTokens === 0 && reportedDelta > 0;

  if (!hasTextDelta && !hasReportedFallbackDelta) {
    if (
      !measured.countersChanged &&
      !toolChanged &&
      measured.hasStreamingTextItem === tracker.hasStreamingTextItem &&
      nextReportedOutputTokens === tracker.reportedOutputTokens &&
      nextTotal === tracker.totalTokens
    ) {
      return tracker;
    }
    return {
      ...tracker,
      hasStreamingTextItem: measured.hasStreamingTextItem,
      toolActivitySignature: measured.toolActivitySignature,
      toolActivitySinceLastDelta,
      itemCounters: measured.itemCounters,
      reportedOutputTokens: nextReportedOutputTokens,
      totalTokens: nextTotal,
    };
  }

  const holdWindowMs = measured.hasStreamingTextItem
    ? Math.max(LIVE_TPS_WINDOW_MS, LIVE_TPS_STREAMING_HOLD_MS)
    : LIVE_TPS_WINDOW_MS;
  const deltaGapMs = tracker.lastDeltaAtMs === null ? null : nowMs - tracker.lastDeltaAtMs;
  const isFreshBurstAfterPause =
    deltaGapMs !== null &&
    (deltaGapMs >= LIVE_TPS_CLIENT_BURST_GAP_MS ||
      (toolActivitySinceLastDelta && deltaGapMs >= LIVE_TPS_ACTIVE_THRESHOLD_MS));

  let nextSamples = isFreshBurstAfterPause
    ? []
    : pruneSamples(tracker.samples, nowMs, holdWindowMs);
  let nextLastClientDeltaAtMs = tracker.lastClientDeltaAtMs;
  let nextLastReportedAtMs = tracker.lastReportedAtMs;

  if (hasTextDelta) {
    // Once real streamed text arrives, drop coarse step-report fallback samples so they never bias live text rate.
    nextSamples = nextSamples.filter((sample) => sample.source === "estimated");

    const appended: Array<LiveTpsSample> = [];
    for (const sample of measured.serverSamples) {
      appended.push({
        timestampMs: nowMs,
        tokens: sample.tokens,
        durationMs: sample.durationMs,
        source: "estimated",
      });
    }

    if (measured.untimedGrowthTokens > 0) {
      const gapMs =
        tracker.lastClientDeltaAtMs === null ? null : nowMs - tracker.lastClientDeltaAtMs;
      const shouldReanchorClientBurst =
        gapMs === null ||
        gapMs >= LIVE_TPS_CLIENT_BURST_GAP_MS ||
        (toolActivitySinceLastDelta && gapMs >= LIVE_TPS_ACTIVE_THRESHOLD_MS);

      if (!shouldReanchorClientBurst && gapMs > 0) {
        appended.push({
          timestampMs: nowMs,
          tokens: measured.untimedGrowthTokens,
          durationMs: gapMs,
          source: "estimated",
        });
      }
      nextLastClientDeltaAtMs = nowMs;
    } else if (measured.hasUntimedAnchor || measured.serverSamples.length > 0) {
      // Anchor new untimed items cleanly without attributing inter-item phase gaps to generation time.
      nextLastClientDeltaAtMs = nowMs;
    }

    if (appended.length > 0) {
      nextSamples = pruneSamples([...nextSamples, ...appended], nowMs, holdWindowMs);
    }
  } else if (hasReportedFallbackDelta) {
    // Provider reported hidden output tokens without streaming text yet: freeze duration at arrival.
    const anchorMs = tracker.lastReportedAtMs ?? tracker.startedAtMs;
    const durationMs = Math.max(500, nowMs - anchorMs);
    nextSamples = pruneSamples(
      [
        ...nextSamples,
        { timestampMs: nowMs, tokens: reportedDelta, durationMs, source: "reported" },
      ],
      nowMs,
      holdWindowMs,
    );
    nextLastReportedAtMs = nowMs;
  }

  return {
    ...tracker,
    lastDeltaAtMs: nowMs,
    lastClientDeltaAtMs: nextLastClientDeltaAtMs,
    lastReportedAtMs: nextLastReportedAtMs,
    hasStreamingTextItem: measured.hasStreamingTextItem,
    toolActivitySignature: measured.toolActivitySignature,
    toolActivitySinceLastDelta: false,
    itemCounters: measured.itemCounters,
    streamedTokens: nextStreamedTokens,
    reportedOutputTokens: nextReportedOutputTokens,
    totalTokens: nextTotal,
    samples: nextSamples,
  };
}

function buildSnapshot(
  tracker: LiveTpsTracker,
  tps: number | null,
  nowMs: number,
): LiveTpsSnapshot {
  const source: LiveTpsSource =
    tracker.reportedOutputTokens > 0 && tracker.reportedOutputTokens >= tracker.streamedTokens * 0.5
      ? "reported"
      : "estimated";
  const activeThresholdMs = tracker.hasStreamingTextItem
    ? LIVE_TPS_STREAMING_HOLD_MS
    : LIVE_TPS_ACTIVE_THRESHOLD_MS;
  const isStreaming =
    tracker.lastDeltaAtMs !== null && nowMs - tracker.lastDeltaAtMs <= activeThresholdMs;

  return {
    tps,
    isStreaming,
    totalTokens: Math.round(tracker.totalTokens),
    source,
  };
}

/**
 * Sample smoothed real-time TPS over recent measured generation intervals for display on a UI tick.
 */
export function sampleLiveTps(
  tracker: LiveTpsTracker,
  nowMs: number,
): { readonly tracker: LiveTpsTracker; readonly snapshot: LiveTpsSnapshot } {
  const activeThresholdMs = tracker.hasStreamingTextItem
    ? LIVE_TPS_STREAMING_HOLD_MS
    : LIVE_TPS_ACTIVE_THRESHOLD_MS;
  const windowMs = Math.max(LIVE_TPS_WINDOW_MS, activeThresholdMs);
  const activeSamples = pruneSamples(tracker.samples, nowMs, windowMs);
  const idleMs = tracker.lastDeltaAtMs === null ? null : Math.max(0, nowMs - tracker.lastDeltaAtMs);

  let rawTps: number | null;
  if (tracker.lastDeltaAtMs === null || idleMs === null) {
    rawTps = null;
  } else if (idleMs > activeThresholdMs) {
    rawTps = 0;
  } else if (activeSamples.length > 0) {
    let totalTokens = 0;
    let totalDurationMs = 0;
    for (const sample of activeSamples) {
      totalTokens += sample.tokens;
      totalDurationMs += sample.durationMs;
    }
    if (totalDurationMs < LIVE_TPS_MIN_ELAPSED_MS) {
      rawTps = tracker.smoothedTps;
    } else {
      rawTps = totalTokens / (totalDurationMs / 1_000);
    }
  } else {
    rawTps = tracker.smoothedTps;
  }

  let nextSmoothed: number | null;
  if (rawTps === null) {
    nextSmoothed = null;
  } else if (rawTps === 0) {
    nextSmoothed =
      tracker.smoothedTps !== null && tracker.smoothedTps >= 0.1 ? tracker.smoothedTps * 0.5 : 0;
  } else if (tracker.smoothedTps === null || tracker.smoothedTps < 0.1) {
    nextSmoothed = rawTps;
  } else {
    nextSmoothed = tracker.smoothedTps * 0.55 + rawTps * 0.45;
  }

  const nextTracker: LiveTpsTracker = {
    ...tracker,
    samples: activeSamples,
    smoothedTps: nextSmoothed,
  };

  return {
    tracker: nextTracker,
    snapshot: buildSnapshot(nextTracker, nextSmoothed, nowMs),
  };
}

export function formatLiveTps(tps: number | null): string {
  if (tps === null) return "--";
  const clamped = Math.max(0, tps);
  return clamped >= 100 ? String(Math.round(clamped)) : clamped.toFixed(1);
}
