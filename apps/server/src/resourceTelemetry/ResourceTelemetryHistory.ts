import type {
  DesktopHostTelemetrySnapshot,
  ResourceMonitorSnapshotEvent,
  ResourceTelemetryHealth,
  ResourceTelemetryHistory,
  ResourceTelemetryHistoryBucket,
  ResourceTelemetryProcess,
  ResourceTelemetryProcessSummary,
} from "@t3tools/contracts/resourceTelemetry";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import {
  categoryGroup,
  emptyTelemetryCounters,
  isFixedCommandLabel,
  MAX_DELTA_INTERVAL_MS,
  mergeProcesses,
  processIdentityKey,
  sampleProcessDelta,
  type ProcessDelta,
  type ProcessState,
} from "./Model.ts";

const MAX_HISTORY_WINDOW_MS = 60 * 60_000;

export function normalizeResourceTelemetryHistoryInput(input: {
  readonly windowMs: number;
  readonly bucketMs: number;
}): { readonly windowMs: number; readonly bucketMs: number } {
  const windowMs = Math.max(1_000, Math.min(MAX_HISTORY_WINDOW_MS, input.windowMs));
  return {
    windowMs,
    bucketMs: Math.max(1_000, Math.min(windowMs, input.bucketMs)),
  };
}

interface AggregateSample {
  readonly sampledAtMs: number;
  readonly cpuPercent: number;
  readonly rssBytes: number;
  readonly processCount: number;
  readonly ioReadBytes: number;
  readonly ioWriteBytes: number;
}

interface ProcessSummaryAccumulator {
  readonly firstSeenAt: DateTime.Utc;
  latest: ResourceTelemetryProcess;
  cpuPercentTotal: number;
  maxCpuPercent: number;
  cpuTimeMs: number;
  peakRssBytes: number;
  ioReadBytes: number;
  ioWriteBytes: number;
  sampleCount: number;
}

interface ProcessTreeLayout {
  readonly identities: ReadonlyArray<{
    readonly pid: number;
    readonly startTimeMs: number;
    readonly ppid: number;
    readonly name: string;
    readonly command: string;
    readonly electronRole: ResourceMonitorSnapshotEvent["processes"][number]["electronRole"];
  }>;
  readonly externalProcesses:
    | ReadonlyArray<{ readonly pid: number; readonly startTimeMs: number | undefined }>
    | undefined;
  readonly entries: ReadonlyArray<{
    readonly index: number;
    readonly identityKey: string;
    readonly category: ProcessDelta["category"];
    readonly childPids: ReadonlyArray<number>;
    readonly depth: number;
    readonly command: string;
    readonly isBackend: boolean;
  }>;
}

interface SampleTotals {
  readonly cpuPercent: number;
  readonly rssBytes: number;
  readonly processCount: number;
}

/**
 * Records the tree placement mergeProcesses chose for one native-only snapshot. Placement depends
 * only on the identities, parent links, labels and external roots compared in layoutMatches.
 */
function captureLayout(
  snapshot: ResourceMonitorSnapshotEvent,
  deltas: ReadonlyArray<ProcessDelta>,
): ProcessTreeLayout | undefined {
  // mergeProcesses collapses duplicate PIDs, so such a sample keeps no layout.
  if (deltas.length !== snapshot.processes.length) return undefined;
  const indexByPid = new Map<number, number>();
  for (let index = 0; index < snapshot.processes.length; index += 1) {
    const process = snapshot.processes[index]!;
    // Older monitors send raw arguments, which may hold secrets. Never keep them as a cache key.
    if (!isFixedCommandLabel(process.name, process.command)) return undefined;
    indexByPid.set(process.pid, index);
  }
  return {
    identities: snapshot.processes.map((process) => ({
      pid: process.pid,
      startTimeMs: process.startTimeMs,
      ppid: process.ppid,
      name: process.name,
      command: process.command,
      electronRole: process.electronRole,
    })),
    externalProcesses: snapshot.externalProcesses?.map((process) => ({
      pid: process.pid,
      startTimeMs: process.startTimeMs,
    })),
    entries: deltas.map((processDelta) => ({
      index: indexByPid.get(processDelta.process.identity.pid)!,
      identityKey: processDelta.identityKey,
      category: processDelta.category,
      childPids: processDelta.process.childPids,
      depth: processDelta.process.depth,
      command: processDelta.process.command,
      isBackend: categoryGroup(processDelta.category) === "backend",
    })),
  };
}

function layoutMatches(layout: ProcessTreeLayout, snapshot: ResourceMonitorSnapshotEvent): boolean {
  const processes = snapshot.processes;
  if (processes.length !== layout.identities.length) return false;
  for (let index = 0; index < processes.length; index += 1) {
    const process = processes[index]!;
    const identity = layout.identities[index]!;
    if (
      process.pid !== identity.pid ||
      process.startTimeMs !== identity.startTimeMs ||
      process.ppid !== identity.ppid ||
      process.name !== identity.name ||
      process.command !== identity.command ||
      process.electronRole !== identity.electronRole
    ) {
      return false;
    }
  }
  const externalProcesses = snapshot.externalProcesses;
  if (externalProcesses === undefined || layout.externalProcesses === undefined) {
    return externalProcesses === layout.externalProcesses;
  }
  if (externalProcesses.length !== layout.externalProcesses.length) return false;
  for (let index = 0; index < externalProcesses.length; index += 1) {
    const process = externalProcesses[index]!;
    const expected = layout.externalProcesses[index]!;
    if (process.pid !== expected.pid || process.startTimeMs !== expected.startTimeMs) {
      return false;
    }
  }
  return true;
}

const EMPTY_PID_SET: ReadonlySet<number> = new Set();
const EMPTY_START_TIMES: ReadonlyMap<number, number> = new Map();

function isLegacyBackendCategory(category: ResourceTelemetryProcess["category"]): boolean {
  return (
    category === "server" ||
    category === "server-child" ||
    category === "provider-root" ||
    category === "terminal-root"
  );
}

export interface BuildResourceTelemetryHistoryInput {
  readonly readAt: DateTime.Utc;
  readonly windowMs: number;
  readonly bucketMs: number;
  readonly sinceTimestamp?: number | undefined;
  readonly sampleIntervalMs: number;
  readonly serverPid: number;
  readonly sidecarPid: Option.Option<number>;
  readonly desktopSnapshot: Option.Option<DesktopHostTelemetrySnapshot>;
  readonly snapshots: ReadonlyArray<ResourceMonitorSnapshotEvent>;
  readonly health: ResourceTelemetryHealth;
}

export type ResourceTelemetryHistoryWithLegacyBuckets = ResourceTelemetryHistory & {
  readonly legacyBackendBuckets?: ReadonlyArray<ResourceTelemetryHistoryBucket>;
};

function alignedBucketStart(ms: number, bucketMs: number): number {
  return Math.floor(ms / bucketMs) * bucketMs;
}

function finalizeProcessSummaries(
  summaries: ReadonlyMap<string, ProcessSummaryAccumulator>,
  latestSnapshotMs: number | undefined,
): ReadonlyArray<ResourceTelemetryProcessSummary> {
  const topProcesses: ResourceTelemetryProcessSummary[] = [];
  for (const accumulator of summaries.values()) {
    const latest = accumulator.latest;
    const isCurrent = DateTime.toEpochMillis(latest.lastSeenAt) === latestSnapshotMs;
    topProcesses.push({
      identity: latest.identity,
      ppid: latest.ppid,
      depth: latest.depth,
      name: latest.name,
      command: latest.command,
      category: latest.category,
      firstSeenAt: accumulator.firstSeenAt,
      lastSeenAt: latest.lastSeenAt,
      currentCpuPercent: isCurrent ? latest.cpuPercent : 0,
      avgCpuPercent: accumulator.cpuPercentTotal / accumulator.sampleCount,
      maxCpuPercent: accumulator.maxCpuPercent,
      cpuTimeMs: accumulator.cpuTimeMs,
      currentRssBytes: isCurrent ? latest.residentBytes : 0,
      peakRssBytes: accumulator.peakRssBytes,
      ioReadBytes: accumulator.ioReadBytes,
      ioWriteBytes: accumulator.ioWriteBytes,
      ioSemantics: latest.ioSemantics,
      sampleCount: accumulator.sampleCount,
    });
  }
  return topProcesses.toSorted(
    (left, right) => right.cpuTimeMs - left.cpuTimeMs || right.peakRssBytes - left.peakRssBytes,
  );
}

function buildBuckets(input: {
  readonly samples: ReadonlyArray<AggregateSample>;
  readonly nowMs: number;
  readonly windowMs: number;
  readonly bucketMs: number;
  readonly startMs: number;
}): ReadonlyArray<ResourceTelemetryHistoryBucket> {
  const buckets: ResourceTelemetryHistoryBucket[] = [];
  // Samples arrive sorted by sampledAtMs, so one cursor walks them across all buckets.
  let index = 0;
  let startedAtMs = input.startMs;
  while (startedAtMs < input.nowMs) {
    const nextGridMs = alignedBucketStart(startedAtMs, input.bucketMs) + input.bucketMs;
    const endedAtMs = Math.min(input.nowMs, nextGridMs);
    const isLastBucket = endedAtMs === input.nowMs;
    while (index < input.samples.length && input.samples[index]!.sampledAtMs < startedAtMs) {
      index += 1;
    }
    let count = 0;
    let cpuTotal = 0;
    let maxCpuPercent = -Infinity;
    let maxRssBytes = -Infinity;
    let maxProcessCount = -Infinity;
    let ioReadBytes = 0;
    let ioWriteBytes = 0;
    while (index < input.samples.length) {
      const sample = input.samples[index]!;
      if (isLastBucket ? sample.sampledAtMs > endedAtMs : sample.sampledAtMs >= endedAtMs) {
        break;
      }
      count += 1;
      cpuTotal += sample.cpuPercent;
      maxCpuPercent = Math.max(maxCpuPercent, sample.cpuPercent);
      maxRssBytes = Math.max(maxRssBytes, sample.rssBytes);
      maxProcessCount = Math.max(maxProcessCount, sample.processCount);
      ioReadBytes += sample.ioReadBytes;
      ioWriteBytes += sample.ioWriteBytes;
      index += 1;
    }
    buckets.push({
      startedAt: DateTime.makeUnsafe(startedAtMs),
      endedAt: DateTime.makeUnsafe(endedAtMs),
      avgCpuPercent: count === 0 ? 0 : cpuTotal / count,
      maxCpuPercent: count === 0 ? 0 : maxCpuPercent,
      maxRssBytes: count === 0 ? 0 : maxRssBytes,
      ioReadBytes,
      ioWriteBytes,
      maxProcessCount: count === 0 ? 0 : maxProcessCount,
    });
    startedAtMs = endedAtMs;
  }
  return buckets;
}

export function buildResourceTelemetryHistory(
  input: BuildResourceTelemetryHistoryInput,
): ResourceTelemetryHistoryWithLegacyBuckets & {
  readonly legacyBackendBuckets: ReadonlyArray<ResourceTelemetryHistoryBucket>;
} {
  const readAtMs = DateTime.toEpochMillis(input.readAt);
  const { windowMs, bucketMs } = normalizeResourceTelemetryHistoryInput(input);
  const windowStartMs = readAtMs - windowMs;
  const eligibleSnapshots: ResourceMonitorSnapshotEvent[] = [];
  let needsSort = false;
  let previousEligibleAtMs = -Infinity;
  for (const snapshot of input.snapshots) {
    if (!(snapshot.sampledAtUnixMs <= readAtMs)) continue;
    if (snapshot.sampledAtUnixMs < previousEligibleAtMs) {
      needsSort = true;
    }
    previousEligibleAtMs = snapshot.sampledAtUnixMs;
    eligibleSnapshots.push(snapshot);
  }
  if (needsSort) {
    eligibleSnapshots.sort((left, right) => left.sampledAtUnixMs - right.sampledAtUnixMs);
  }
  let firstInWindowIndex = 0;
  while (
    firstInWindowIndex < eligibleSnapshots.length &&
    eligibleSnapshots[firstInWindowIndex]!.sampledAtUnixMs < windowStartMs
  ) {
    firstInWindowIndex += 1;
  }
  const precedingSnapshot =
    firstInWindowIndex > 0 ? eligibleSnapshots[firstInWindowIndex - 1] : undefined;
  const startIndex = precedingSnapshot ? firstInWindowIndex - 1 : firstInWindowIndex;
  const snapshotCountInWindow = eligibleSnapshots.length - firstInWindowIndex;
  const aggregateSamples: AggregateSample[] = [];
  const legacyBackendAggregateSamples: AggregateSample[] = [];
  const processSummaries = new Map<string, ProcessSummaryAccumulator>();
  let processSampleCount = 0;
  const previous = new Map<string, ProcessState>();
  const counters = emptyTelemetryCounters();
  let previousSnapshotAtMs: number | undefined;
  const earliestSnapshotMs =
    startIndex < eligibleSnapshots.length
      ? eligibleSnapshots[startIndex]!.sampledAtUnixMs
      : undefined;
  const latestSnapshotMs =
    startIndex < eligibleSnapshots.length
      ? eligibleSnapshots[eligibleSnapshots.length - 1]!.sampledAtUnixMs
      : undefined;
  // Native history sequences are contiguous unless samples were pruned (e.g. clock rollback).
  let hasSnapshotContinuity = snapshotCountInWindow > 0;
  // Snapshots omitting externalProcesses fall back to the current desktop snapshot, so historical
  // classification can change across reads without advancing sinceTimestamp.
  let hasExplicitExternalProcesses = true;
  for (let index = startIndex; index < eligibleSnapshots.length; index += 1) {
    const snapshot = eligibleSnapshots[index]!;
    if (index > startIndex && snapshot.sequence !== eligibleSnapshots[index - 1]!.sequence + 1) {
      hasSnapshotContinuity = false;
    }
    if (snapshot.externalProcesses === undefined) {
      hasExplicitExternalProcesses = false;
    }
  }
  const fallbackElectronRootPids = new Set<number>();
  const fallbackElectronRootStartTimes = new Map<number, number>();
  Option.match(input.desktopSnapshot, {
    onNone: () => undefined,
    onSome: (desktopSnapshot) => {
      fallbackElectronRootPids.add(desktopSnapshot.electronPid);
      const creationTimeMs = desktopSnapshot.electronProcesses.find(
        (metric) => metric.pid === desktopSnapshot.electronPid,
      )?.creationTimeMs;
      if (creationTimeMs !== undefined) {
        fallbackElectronRootStartTimes.set(desktopSnapshot.electronPid, creationTimeMs);
      }
    },
  });
  const fallbackHasStartlessElectronRoot =
    fallbackElectronRootPids.size > fallbackElectronRootStartTimes.size;
  const baselineHorizonMs = earliestSnapshotMs ?? windowStartMs;
  const uncoveredPrefixEndSlotMs =
    precedingSnapshot === undefined && earliestSnapshotMs !== undefined
      ? alignedBucketStart(earliestSnapshotMs, bucketMs)
      : undefined;
  const latestSnapshotSlotMs =
    latestSnapshotMs !== undefined ? alignedBucketStart(latestSnapshotMs, bucketMs) : undefined;
  const recomputedSlotStarts = new Set<number>([alignedBucketStart(windowStartMs, bucketMs)]);
  // Scoped to this replay: consecutive samples with the same tree reuse its placement.
  let layout: ProcessTreeLayout | undefined;

  for (let index = startIndex; index < eligibleSnapshots.length; index += 1) {
    const snapshot = eligibleSnapshots[index]!;
    const deltaWindowFraction =
      previousSnapshotAtMs !== undefined &&
      previousSnapshotAtMs < windowStartMs &&
      snapshot.sampledAtUnixMs > previousSnapshotAtMs
        ? Math.max(
            0,
            Math.min(
              1,
              (snapshot.sampledAtUnixMs - windowStartMs) /
                (snapshot.sampledAtUnixMs - previousSnapshotAtMs),
            ),
          )
        : 1;
    previousSnapshotAtMs = snapshot.sampledAtUnixMs;
    const externalProcesses = snapshot.externalProcesses;
    let electronRootPids: ReadonlySet<number>;
    let electronRootStartTimes: ReadonlyMap<number, number>;
    let hasStartlessElectronRoot: boolean;
    if (externalProcesses === undefined) {
      electronRootPids = fallbackElectronRootPids;
      electronRootStartTimes = fallbackElectronRootStartTimes;
      hasStartlessElectronRoot = fallbackHasStartlessElectronRoot;
    } else if (externalProcesses.length === 0) {
      electronRootPids = EMPTY_PID_SET;
      electronRootStartTimes = EMPTY_START_TIMES;
      hasStartlessElectronRoot = false;
    } else {
      const pids = new Set<number>();
      const startTimes = new Map<number, number>();
      for (const process of externalProcesses) {
        pids.add(process.pid);
        if (process.startTimeMs !== undefined) {
          startTimes.set(process.pid, process.startTimeMs);
        }
      }
      electronRootPids = pids;
      electronRootStartTimes = startTimes;
      hasStartlessElectronRoot = pids.size > startTimes.size;
    }
    const inWindow = snapshot.sampledAtUnixMs >= windowStartMs;
    if (inWindow) {
      const slotMs = alignedBucketStart(snapshot.sampledAtUnixMs, bucketMs);
      if (!recomputedSlotStarts.has(slotMs)) {
        const withinBaselineHorizon =
          snapshot.sampledAtUnixMs - baselineHorizonMs <= MAX_DELTA_INTERVAL_MS;
        if (deltaWindowFraction < 1) {
          recomputedSlotStarts.add(slotMs);
        } else if (withinBaselineHorizon || hasStartlessElectronRoot) {
          for (const process of snapshot.processes) {
            const identityKey = processIdentityKey(process.pid, process.startTimeMs);
            const previousState = previous.get(identityKey);
            if (
              (previousState === undefined && withinBaselineHorizon) ||
              (hasStartlessElectronRoot &&
                electronRootPids.has(process.pid) &&
                !electronRootStartTimes.has(process.pid) &&
                previousState?.process.category !== "electron-main")
            ) {
              recomputedSlotStarts.add(slotMs);
              break;
            }
          }
        }
      }
    }
    let deltas: ReadonlyArray<ProcessDelta>;
    let allT3: SampleTotals;
    let backend: SampleTotals;
    if (layout !== undefined && layoutMatches(layout, snapshot)) {
      const sampledAt = DateTime.makeUnsafe(snapshot.sampledAtUnixMs);
      const replayedDeltas: ProcessDelta[] = [];
      let cpuPercent = 0;
      let rssBytes = 0;
      let backendCpuPercent = 0;
      let backendRssBytes = 0;
      let backendCount = 0;
      for (const entry of layout.entries) {
        const processDelta = sampleProcessDelta({
          process: snapshot.processes[entry.index]!,
          identityKey: entry.identityKey,
          previous: previous.get(entry.identityKey),
          counterSampledAtMs: snapshot.sampledAtUnixMs,
          sampledAt,
          category: entry.category,
          childPids: entry.childPids,
          depth: entry.depth,
          command: entry.command,
          electronMetric: undefined,
          updatePrevious: true,
        });
        previous.set(entry.identityKey, {
          process: processDelta.process,
          sampledAtMs: snapshot.sampledAtUnixMs,
        });
        replayedDeltas.push(processDelta);
        cpuPercent += processDelta.process.cpuPercent;
        rssBytes += processDelta.process.residentBytes;
        if (entry.isBackend) {
          backendCpuPercent += processDelta.process.cpuPercent;
          backendRssBytes += processDelta.process.residentBytes;
          backendCount += 1;
        }
      }
      deltas = replayedDeltas;
      allT3 = { cpuPercent, rssBytes, processCount: replayedDeltas.length };
      backend = {
        cpuPercent: backendCpuPercent,
        rssBytes: backendRssBytes,
        processCount: backendCount,
      };
    } else {
      const merged = mergeProcesses({
        serverPid: input.serverPid,
        sidecarPid: input.sidecarPid,
        fallbackSampledAtMs: snapshot.sampledAtUnixMs,
        nativeSnapshot: Option.some(snapshot),
        desktopSnapshot: Option.none(),
        electronRootPids,
        electronRootStartTimes,
        previous,
        counters,
        updatePrevious: true,
        accumulateCounters: false,
      });
      // Keep absent identities' baselines without copying every exited process on each sample.
      for (const [identityKey, state] of merged.previous) {
        previous.set(identityKey, state);
      }
      deltas = merged.deltas;
      allT3 = {
        cpuPercent: merged.groups.allT3.currentCpuPercent,
        rssBytes: merged.groups.allT3.currentRssBytes,
        processCount: merged.groups.allT3.processCount,
      };
      backend = {
        cpuPercent: merged.groups.backend.currentCpuPercent,
        rssBytes: merged.groups.backend.currentRssBytes,
        processCount: merged.groups.backend.processCount,
      };
      layout = captureLayout(snapshot, merged.deltas);
    }
    if (!inWindow) {
      continue;
    }
    let ioReadTotal = 0;
    let ioWriteTotal = 0;
    let backendIoReadTotal = 0;
    let backendIoWriteTotal = 0;
    const scaleDeltas = deltaWindowFraction !== 1;
    for (const processDelta of deltas) {
      const cpuTimeMs = scaleDeltas
        ? Math.round(processDelta.cpuTimeMs * deltaWindowFraction)
        : processDelta.cpuTimeMs;
      const ioReadBytes = scaleDeltas
        ? Math.round(processDelta.ioReadBytes * deltaWindowFraction)
        : processDelta.ioReadBytes;
      const ioWriteBytes = scaleDeltas
        ? Math.round(processDelta.ioWriteBytes * deltaWindowFraction)
        : processDelta.ioWriteBytes;
      ioReadTotal += ioReadBytes;
      ioWriteTotal += ioWriteBytes;
      if (isLegacyBackendCategory(processDelta.category)) {
        backendIoReadTotal += ioReadBytes;
        backendIoWriteTotal += ioWriteBytes;
      }
      const process = processDelta.process;
      const accumulator = processSummaries.get(processDelta.identityKey);
      if (accumulator === undefined) {
        processSummaries.set(processDelta.identityKey, {
          firstSeenAt: process.firstSeenAt,
          latest: process,
          cpuPercentTotal: process.cpuPercent,
          maxCpuPercent: process.cpuPercent,
          cpuTimeMs,
          peakRssBytes: process.residentBytes,
          ioReadBytes,
          ioWriteBytes,
          sampleCount: 1,
        });
      } else {
        accumulator.latest = process;
        accumulator.cpuPercentTotal += process.cpuPercent;
        accumulator.maxCpuPercent = Math.max(accumulator.maxCpuPercent, process.cpuPercent);
        accumulator.cpuTimeMs += cpuTimeMs;
        accumulator.peakRssBytes = Math.max(accumulator.peakRssBytes, process.residentBytes);
        accumulator.ioReadBytes += ioReadBytes;
        accumulator.ioWriteBytes += ioWriteBytes;
        accumulator.sampleCount += 1;
      }
    }
    processSampleCount += deltas.length;
    aggregateSamples.push({
      sampledAtMs: snapshot.sampledAtUnixMs,
      ...allT3,
      ioReadBytes: ioReadTotal,
      ioWriteBytes: ioWriteTotal,
    });
    legacyBackendAggregateSamples.push({
      sampledAtMs: snapshot.sampledAtUnixMs,
      ...backend,
      ioReadBytes: backendIoReadTotal,
      ioWriteBytes: backendIoWriteTotal,
    });
  }

  const incrementalRequested =
    input.sinceTimestamp !== undefined &&
    input.sinceTimestamp >= windowStartMs &&
    input.sinceTimestamp <= readAtMs;
  const tailStartMs = incrementalRequested
    ? Math.max(windowStartMs, alignedBucketStart(input.sinceTimestamp!, bucketMs))
    : windowStartMs;
  const fullBuckets = buildBuckets({
    samples: aggregateSamples,
    nowMs: readAtMs,
    windowMs,
    bucketMs,
    startMs: windowStartMs,
  });
  const fullLegacyBackendBuckets = buildBuckets({
    samples: legacyBackendAggregateSamples,
    nowMs: readAtMs,
    windowMs,
    bucketMs,
    startMs: windowStartMs,
  });
  const sliceIncremental = (buckets: ReadonlyArray<ResourceTelemetryHistoryBucket>) =>
    buckets.filter((bucket) => {
      const startedAtMs = DateTime.toEpochMillis(bucket.startedAt);
      const slotMs = alignedBucketStart(startedAtMs, bucketMs);
      return (
        (uncoveredPrefixEndSlotMs !== undefined && slotMs <= uncoveredPrefixEndSlotMs) ||
        (latestSnapshotSlotMs !== undefined && slotMs >= latestSnapshotSlotMs) ||
        recomputedSlotStarts.has(slotMs) ||
        startedAtMs >= tailStartMs
      );
    });
  const canSliceIncremental =
    incrementalRequested && hasSnapshotContinuity && hasExplicitExternalProcesses;
  const slicedBuckets = canSliceIncremental ? sliceIncremental(fullBuckets) : fullBuckets;
  const isIncremental = canSliceIncremental && slicedBuckets.length < fullBuckets.length;
  const slicedLegacyBackendBuckets = isIncremental
    ? sliceIncremental(fullLegacyBackendBuckets)
    : fullLegacyBackendBuckets;

  return {
    readAt: input.readAt,
    windowMs,
    bucketMs,
    sampleIntervalMs: input.sampleIntervalMs,
    retainedSampleCount: aggregateSamples.length + processSampleCount,
    buckets: isIncremental ? slicedBuckets : fullBuckets,
    legacyBackendBuckets: slicedLegacyBackendBuckets,
    topProcesses: finalizeProcessSummaries(processSummaries, latestSnapshotMs),
    health: input.health,
    ...(isIncremental ? { incremental: true } : {}),
  };
}
