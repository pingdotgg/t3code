import type {
  DesktopHostTelemetrySnapshot,
  ResourceMonitorSnapshotEvent,
  ResourceTelemetryHealth,
  ResourceTelemetryHistory,
  ResourceTelemetryHistoryBucket,
  ResourceTelemetryProcess,
  ResourceTelemetryProcessSummary,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import {
  emptyTelemetryCounters,
  MAX_DELTA_INTERVAL_MS,
  mergeProcesses,
  processIdentityKey,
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

interface ProcessSample {
  readonly sampledAtMs: number;
  readonly process: ResourceTelemetryProcess;
  readonly cpuTimeMs: number;
  readonly ioReadBytes: number;
  readonly ioWriteBytes: number;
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

function summarizeProcesses(
  samples: ReadonlyArray<ProcessSample>,
): ReadonlyArray<ResourceTelemetryProcessSummary> {
  const groups = new Map<string, ProcessSample[]>();
  for (const sample of samples) {
    const identityKey = processIdentityKey(
      sample.process.identity.pid,
      sample.process.identity.startTimeMs,
    );
    const current = groups.get(identityKey) ?? [];
    current.push(sample);
    groups.set(identityKey, current);
  }

  return [...groups.values()]
    .map((processSamples): ResourceTelemetryProcessSummary => {
      const sorted = processSamples.toSorted((left, right) => left.sampledAtMs - right.sampledAtMs);
      const first = sorted[0]!;
      const latest = sorted[sorted.length - 1]!;
      const cpuTotal = sorted.reduce((total, sample) => total + sample.process.cpuPercent, 0);
      return {
        identity: latest.process.identity,
        ppid: latest.process.ppid,
        depth: latest.process.depth,
        name: latest.process.name,
        command: latest.process.command,
        category: latest.process.category,
        firstSeenAt: first.process.firstSeenAt,
        lastSeenAt: latest.process.lastSeenAt,
        currentCpuPercent: latest.process.cpuPercent,
        avgCpuPercent: cpuTotal / sorted.length,
        maxCpuPercent: Math.max(...sorted.map((sample) => sample.process.cpuPercent)),
        cpuTimeMs: sorted.reduce((total, sample) => total + sample.cpuTimeMs, 0),
        currentRssBytes: latest.process.residentBytes,
        peakRssBytes: Math.max(...sorted.map((sample) => sample.process.residentBytes)),
        ioReadBytes: sorted.reduce((total, sample) => total + sample.ioReadBytes, 0),
        ioWriteBytes: sorted.reduce((total, sample) => total + sample.ioWriteBytes, 0),
        ioSemantics: latest.process.ioSemantics,
        sampleCount: sorted.length,
      };
    })
    .toSorted(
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
  const eligibleSnapshots = input.snapshots
    .filter((snapshot) => snapshot.sampledAtUnixMs <= readAtMs)
    .toSorted((left, right) => left.sampledAtUnixMs - right.sampledAtUnixMs);
  const snapshotsInWindow = eligibleSnapshots.filter(
    (snapshot) => snapshot.sampledAtUnixMs >= windowStartMs,
  );
  const precedingSnapshot = eligibleSnapshots.findLast(
    (snapshot) => snapshot.sampledAtUnixMs < windowStartMs,
  );
  const snapshots = precedingSnapshot
    ? [precedingSnapshot, ...snapshotsInWindow]
    : snapshotsInWindow;
  const aggregateSamples: AggregateSample[] = [];
  const legacyBackendAggregateSamples: AggregateSample[] = [];
  const processSamples: ProcessSample[] = [];
  const previous = new Map<string, ProcessState>();
  const counters = emptyTelemetryCounters();
  let previousSnapshotAtMs: number | undefined;
  const earliestSnapshotMs = snapshots[0]?.sampledAtUnixMs;
  const latestSnapshotMs = snapshots[snapshots.length - 1]?.sampledAtUnixMs;
  // Native history sequences are contiguous unless samples were pruned (e.g. clock rollback).
  const hasSnapshotContinuity =
    snapshotsInWindow.length > 0 &&
    snapshots.every(
      (snapshot, index) => index === 0 || snapshot.sequence === snapshots[index - 1]!.sequence + 1,
    );
  // Snapshots omitting externalProcesses fall back to the current desktop snapshot, so historical
  // classification can change across reads without advancing sinceTimestamp.
  const hasExplicitExternalProcesses = snapshots.every(
    (snapshot) => snapshot.externalProcesses !== undefined,
  );
  const baselineHorizonMs = earliestSnapshotMs ?? windowStartMs;
  const uncoveredPrefixEndSlotMs =
    precedingSnapshot === undefined && earliestSnapshotMs !== undefined
      ? alignedBucketStart(earliestSnapshotMs, bucketMs)
      : undefined;
  const latestSnapshotSlotMs =
    latestSnapshotMs !== undefined ? alignedBucketStart(latestSnapshotMs, bucketMs) : undefined;
  const recomputedSlotStarts = new Set<number>([alignedBucketStart(windowStartMs, bucketMs)]);

  for (const snapshot of snapshots) {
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
    const recordedExternalProcesses =
      snapshot.externalProcesses ??
      Option.match(input.desktopSnapshot, {
        onNone: () => [],
        onSome: (desktopSnapshot) => [
          {
            pid: desktopSnapshot.electronPid,
            startTimeMs: desktopSnapshot.electronProcesses.find(
              (metric) => metric.pid === desktopSnapshot.electronPid,
            )?.creationTimeMs,
          },
        ],
      });
    const electronRootPids = new Set(recordedExternalProcesses.map((process) => process.pid));
    const electronRootStartTimes = new Map(
      recordedExternalProcesses.flatMap((process) =>
        process.startTimeMs === undefined ? [] : [[process.pid, process.startTimeMs] as const],
      ),
    );
    const inWindow = snapshot.sampledAtUnixMs >= windowStartMs;
    if (inWindow) {
      const slotMs = alignedBucketStart(snapshot.sampledAtUnixMs, bucketMs);
      if (deltaWindowFraction < 1) {
        recomputedSlotStarts.add(slotMs);
      } else {
        for (const process of snapshot.processes) {
          const identityKey = processIdentityKey(process.pid, process.startTimeMs);
          const previousState = previous.get(identityKey);
          if (
            (previousState === undefined &&
              snapshot.sampledAtUnixMs - baselineHorizonMs <= MAX_DELTA_INTERVAL_MS) ||
            (electronRootPids.has(process.pid) &&
              !electronRootStartTimes.has(process.pid) &&
              previousState?.process.category !== "electron-main")
          ) {
            recomputedSlotStarts.add(slotMs);
            break;
          }
        }
      }
    }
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
    if (!inWindow) {
      continue;
    }
    const deltas =
      deltaWindowFraction === 1
        ? merged.deltas
        : merged.deltas.map((delta) => ({
            ...delta,
            cpuTimeMs: Math.round(delta.cpuTimeMs * deltaWindowFraction),
            ioReadBytes: Math.round(delta.ioReadBytes * deltaWindowFraction),
            ioWriteBytes: Math.round(delta.ioWriteBytes * deltaWindowFraction),
          }));
    const deltasByIdentity = new Map(
      deltas.map((processDelta) => [processDelta.identityKey, processDelta]),
    );
    aggregateSamples.push({
      sampledAtMs: snapshot.sampledAtUnixMs,
      cpuPercent: merged.groups.allT3.currentCpuPercent,
      rssBytes: merged.groups.allT3.currentRssBytes,
      processCount: merged.groups.allT3.processCount,
      ioReadBytes: deltas.reduce((total, process) => total + process.ioReadBytes, 0),
      ioWriteBytes: deltas.reduce((total, process) => total + process.ioWriteBytes, 0),
    });
    const backendDeltas = deltas.filter(
      (processDelta) =>
        processDelta.category === "server" ||
        processDelta.category === "server-child" ||
        processDelta.category === "provider-root" ||
        processDelta.category === "terminal-root",
    );
    legacyBackendAggregateSamples.push({
      sampledAtMs: snapshot.sampledAtUnixMs,
      cpuPercent: merged.groups.backend.currentCpuPercent,
      rssBytes: merged.groups.backend.currentRssBytes,
      processCount: merged.groups.backend.processCount,
      ioReadBytes: backendDeltas.reduce((total, process) => total + process.ioReadBytes, 0),
      ioWriteBytes: backendDeltas.reduce((total, process) => total + process.ioWriteBytes, 0),
    });
    for (const process of merged.processes) {
      const processDelta = deltasByIdentity.get(
        processIdentityKey(process.identity.pid, process.identity.startTimeMs),
      );
      processSamples.push({
        sampledAtMs: snapshot.sampledAtUnixMs,
        process,
        cpuTimeMs: processDelta?.cpuTimeMs ?? 0,
        ioReadBytes: processDelta?.ioReadBytes ?? 0,
        ioWriteBytes: processDelta?.ioWriteBytes ?? 0,
      });
    }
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
    retainedSampleCount: aggregateSamples.length + processSamples.length,
    buckets: isIncremental ? slicedBuckets : fullBuckets,
    legacyBackendBuckets: slicedLegacyBackendBuckets,
    topProcesses: summarizeProcesses(processSamples),
    health: input.health,
    ...(isIncremental ? { incremental: true } : {}),
  };
}
