import * as NodeNet from "node:net";
import type {
  ProgressCancelHttpInput,
  ProgressDismissInput,
  ProgressLaneSnapshot,
  ProgressResourceUsage,
  ProgressListInput,
  ProgressListResult,
  ProgressReportHttpInput,
  ProgressTaskSnapshot,
} from "@t3tools/contracts/progress";
import { formatHostForUrl, normalizeHostname } from "@t3tools/shared/hostClassification";
import {
  type EwmaRateState,
  parseTerminalProgressChunk,
  updateEwmaEta,
  rollupProgressTask,
  isProgressComplete as isComplete,
  upsertProgressLane,
} from "@t3tools/shared/progressReporter";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { runtimeOriginForConfig } from "../serverRuntimeState.ts";
import { ServerConfig } from "../config.ts";
import { makeProgressHistory } from "./ProgressHistory.ts";
import { reportedCpuPercent } from "../resourceTelemetry/hostCpu.ts";
import { makeProcessTreeSampler } from "./processTreeMetrics.ts";

const MAX_TASKS = 64;
const COMPLETED_TTL_MS = 60_000;
const STALE_ACTIVE_TTL_MS = 10 * 60_000;

interface Tracker {
  ewma: EwmaRateState | null;
  peak: number;
  deadlineMs?: number | null;
}

interface InternalProgressTask {
  attemptId: string | undefined;
  snapshot: ProgressTaskSnapshot;
  build: Tracker;
  lanes: Map<string, Tracker>;
  updatedAtMs: number;
}

function withPeak(usage: ProgressResourceUsage | null | undefined, tracker: Tracker) {
  if (!usage) return null;
  tracker.peak = Math.max(tracker.peak, usage.memoryBytes ?? 0, usage.peakMemoryBytes ?? 0);
  return tracker.peak ? { ...usage, peakMemoryBytes: tracker.peak } : usage;
}

function summarizeBuild(snapshot: ProgressTaskSnapshot, tracker: Tracker, nowMs: number) {
  const remaining =
    tracker.deadlineMs == null ? null : Math.ceil((tracker.deadlineMs - nowMs) / 1000);
  const rolled = rollupProgressTask(
    remaining == null || !snapshot.etaSeconds
      ? snapshot
      : { ...snapshot, etaSeconds: remaining > 0 ? remaining : null },
  );
  // Peaks of independent workers can occur at different times. Track the combined RSS as observed.
  const usage =
    !snapshot.resources && rolled.resources?.memoryBytes != null
      ? { ...rolled.resources, peakMemoryBytes: rolled.resources.memoryBytes }
      : rolled.resources;
  return { ...rolled, resources: withPeak(usage, tracker) };
}

export interface ProgressReporterShape {
  readonly token: string;
  readonly environmentFor: (input: {
    readonly threadId: string;
    readonly terminalId?: string;
  }) => Record<string, string>;
  readonly reportHttp: (input: ProgressReportHttpInput) => Effect.Effect<ProgressTaskSnapshot>;
  readonly cancelHttp: (
    input: ProgressCancelHttpInput,
  ) => Effect.Effect<{ readonly dismissed: boolean }>;
  readonly ingestTerminalOutput: (input: {
    readonly threadId: string;
    readonly terminalId: string;
    readonly pid?: number;
    readonly chunk: string;
  }) => void;
  readonly listTasks: (input: ProgressListInput) => Effect.Effect<ProgressListResult>;
  readonly dismissTask: (
    input: ProgressDismissInput,
  ) => Effect.Effect<{ readonly dismissed: boolean }>;
}

export class ProgressReporterService extends Context.Service<
  ProgressReporterService,
  ProgressReporterShape
>()("t3/progress/ProgressReporterService") {}

const makeProgressReporterService = Effect.fn("ProgressReporterService.make")(function* () {
  const config = yield* ServerConfig;
  const sampleTrees = yield* makeProcessTreeSampler();
  const clock = yield* Clock.Clock;
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  const token = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  const tasks = new Map<string, InternalProgressTask>();
  const history = yield* makeProgressHistory(config.stateDir);

  const prune = (nowMs: number) => {
    for (const [id, entry] of tasks) {
      const age = nowMs - entry.updatedAtMs;
      if (age > COMPLETED_TTL_MS && isComplete(entry.snapshot)) {
        tasks.delete(id);
      } else if (age > STALE_ACTIVE_TTL_MS) {
        tasks.delete(id);
      }
    }
    if (tasks.size > MAX_TASKS) {
      const sorted = [...tasks.entries()].toSorted((a, b) => a[1].updatedAtMs - b[1].updatedAtMs);
      for (let i = 0; i < sorted.length - MAX_TASKS; i += 1) {
        tasks.delete(sorted[i]![0]);
      }
    }
  };

  const upsertTask = (input: ProgressReportHttpInput, source: ProgressTaskSnapshot["source"]) => {
    const nowMs = clock.currentTimeMillisUnsafe();
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    prune(nowMs);
    // Only an authoritative build snapshot owns a task. A single-lane upsert can
    // belong to another process and must revoke whole-job cancellation.
    const attemptId =
      source === "http" && input.lanes && !input.laneId ? input.attemptId : undefined;
    const active = tasks.get(input.id);
    const prior = attemptId !== undefined && active?.attemptId !== attemptId ? undefined : active;
    const resuming =
      prior?.snapshot.state === "error" &&
      (input.threadId === undefined || input.threadId === prior.snapshot.threadId) &&
      prior.snapshot.lanes.some(
        (lane) =>
          lane.state === "error" &&
          (lane.id === input.laneId ||
            input.lanes?.some((next) => next.id === lane.id && next.state !== "error")),
      );
    const fresh =
      prior &&
      !resuming &&
      (isComplete(prior.snapshot) || prior.snapshot.state === "error") &&
      input.state !== "completed" &&
      input.state !== "error" &&
      (input.percent ?? 0) < 100;
    const existing = fresh ? undefined : prior;
    // A corrected lane belongs to the same attempt, including its completed siblings and start time.
    const previous =
      resuming && existing
        ? {
            ...existing.snapshot,
            state: "normal" as const,
            percent: null,
            etaSeconds: null,
            detail: null,
            current: null,
            total: null,
            rate: null,
            rateUnit: null,
          }
        : existing?.snapshot;
    const build = existing?.build ?? { ewma: null, peak: 0 };
    const lanes = existing?.lanes ?? new Map<string, Tracker>();

    const update = (
      report: ProgressReportHttpInput,
      prev: ProgressLaneSnapshot | undefined,
      tracker: Tracker,
      hasLanes = false,
    ): ProgressLaneSnapshot => {
      const raw =
        report.percent ??
        (!hasLanes && report.current != null && report.total && report.total > 0
          ? (report.current * 100) / report.total
          : null);
      // Decide completion before rounding so 9,999/10,000 stays active at 99.9% instead of completing early.
      const isExactlyDone =
        report.state === "completed" ||
        (report.percent != null && report.percent >= 100) ||
        (report.percent == null &&
          !hasLanes &&
          report.current != null &&
          report.total != null &&
          report.total > 0 &&
          report.current >= report.total);
      const rounded = raw == null ? null : Math.max(0, Math.min(100, Math.round(raw * 10) / 10));
      const percent = isExactlyDone ? 100 : rounded == null ? null : Math.min(99.9, rounded);
      const state =
        report.state ??
        (isExactlyDone ? "completed" : percent == null ? "indeterminate" : "normal");
      const running = state === "normal" || state === "indeterminate";
      const corrected = prev?.state === "error" && state !== "error";
      const priorRow = corrected || attemptId !== undefined ? undefined : prev;
      const kind = report.kind ?? priorRow?.kind;
      const ui = report.ui ?? priorRow?.ui;
      const transferTarget =
        report.transferTarget === undefined
          ? priorRow?.transferTarget
          : report.transferTarget?.trim().slice(0, 160);
      const restarting =
        running &&
        (prev?.state === "paused" || prev?.state === "completed" || prev?.state === "error");
      // A queued worker has no rate. Explicit null lets milestone reporters opt out of extrapolation.
      const estimate =
        !running || percent == null || hasLanes || report.etaSeconds === null
          ? null
          : updateEwmaEta(
              restarting || (report.total != null && report.total !== prev?.total)
                ? null
                : tracker.ewma,
              percent,
              nowMs,
            );
      tracker.ewma = estimate?.next ?? null;
      tracker.deadlineMs =
        hasLanes && running && report.etaSeconds ? nowMs + report.etaSeconds * 1000 : null;
      const resources = report.resources
        ? {
            ...report.resources,
            ...(report.resources.cpuPercent != null
              ? { cpuPercent: reportedCpuPercent(report.resources.cpuPercent) }
              : {}),
            sampledAt: report.resources.sampledAt ?? nowIso,
          }
        : report.resources === undefined &&
            (report.pid === undefined || report.pid === priorRow?.pid)
          ? (priorRow?.resources ?? null)
          : null;
      return {
        id: report.id,
        label: report.label,
        ...(kind && { kind }),
        ...(ui && { ui }),
        ...(transferTarget && { transferTarget }),
        detail: report.detail ?? priorRow?.detail ?? null,
        percent,
        state,
        current: report.current ?? priorRow?.current ?? null,
        total: report.total ?? priorRow?.total ?? null,
        unit: report.unit ?? priorRow?.unit ?? null,
        rate: report.rate === undefined ? (priorRow?.rate ?? null) : report.rate,
        rateUnit: report.rateUnit ?? priorRow?.rateUnit ?? null,
        pid: report.pid === undefined ? (priorRow?.pid ?? null) : report.pid,
        resources: withPeak(resources, tracker),
        etaSeconds:
          state === "completed"
            ? 0
            : running
              ? (report.etaSeconds ?? estimate?.etaSeconds ?? null)
              : null,
        startedAt: restarting ? nowIso : (prev?.startedAt ?? nowIso),
        updatedAt: nowIso,
      };
    };
    const oldLanes = new Map(previous?.lanes.map((lane) => [lane.id, lane]));
    const updateLane = (report: ProgressReportHttpInput) => {
      const tracker = lanes.get(report.id) ?? { ewma: null, peak: 0 };
      lanes.set(report.id, tracker);
      return update(report, oldLanes.get(report.id), tracker);
    };
    let nextLanes = previous?.lanes ?? [];
    if (input.laneId) {
      const lane = updateLane({
        ...input,
        id: input.laneId,
        label: input.laneLabel || oldLanes.get(input.laneId)?.label || input.laneId,
      });
      nextLanes = upsertProgressLane(nextLanes, lane);
    } else if (input.lanes) {
      const sync = new Map(input.lanes.map((lane) => [lane.id, lane]));
      for (const id of lanes.keys()) if (!sync.has(id)) lanes.delete(id);
      nextLanes = [...sync.values()].map(updateLane);
    }
    const parent = input.laneId
      ? previous
        ? isComplete(previous)
          ? {
              ...previous,
              // Clear stale build-level completion/percentage when restarting a completed build.
              state: "normal" as const,
              percent: null,
              etaSeconds: null,
            }
          : previous
        : update({ id: input.id, label: input.label }, undefined, build, true)
      : update(input, previous, build, nextLanes.length > 0);
    const snapshot: ProgressTaskSnapshot = {
      ...parent,
      label: input.label,
      updatedAt: nowIso,
      threadId: input.threadId ?? previous?.threadId ?? null,
      terminalId: input.terminalId ?? previous?.terminalId ?? null,
      groupId: input.groupId === undefined ? (previous?.groupId ?? null) : input.groupId,
      source,
      lanes: nextLanes,
    };
    tasks.set(input.id, { snapshot, attemptId, build, lanes, updatedAtMs: nowMs });
    const result = summarizeBuild(snapshot, build, nowMs);
    if (resuming && result.state !== "error" && result.state !== "completed")
      history.reopen(snapshot);
    if (result.state === "completed" || (snapshot.state === "error" && !input.laneId)) {
      const peak = (row: ProgressLaneSnapshot, tracker: Tracker) =>
        tracker.peak
          ? { ...row.resources, peakMemoryBytes: tracker.peak }
          : (row.resources ?? null);
      history.record({
        ...result,
        resources: peak(result, build),
        lanes: result.lanes.map((lane) => ({
          ...lane,
          resources: peak(lane, lanes.get(lane.id)!),
        })),
      });
    }
    return result;
  };

  const origin = runtimeOriginForConfig(config, config.port);
  const host = normalizeHostname(new URL(origin).hostname);
  // akcode-progress 0.3 checks the numeric bind address against the URL before sending a token.
  // Avoid setting CLI bind overrides for ordinary loopback sessions.
  const verifiedSession =
    NodeNet.isIP(host) && host !== "127.0.0.1" && host !== "::1"
      ? { T3CODE_HOST: host, T3CODE_PORT: String(config.port) }
      : undefined;
  const environmentFor: ProgressReporterShape["environmentFor"] = ({ threadId, terminalId }) => ({
    AKCODE_PROGRESS: "1",
    AKCODE_PROGRESS_VERSION: "2",
    T3CODE_THREAD_ID: threadId,
    ...verifiedSession,
    T3CODE_PROGRESS_URL: verifiedSession
      ? `http://${formatHostForUrl(host)}:${config.port}/api/progress`
      : `${origin}/api/progress`,
    T3CODE_PROGRESS_TOKEN: token,
    AKCODE_THREAD_ID: threadId,
    ...(terminalId === undefined
      ? {}
      : { T3CODE_TERMINAL_ID: terminalId, AKCODE_TERMINAL_ID: terminalId }),
  });

  const reportHttp = Effect.fn("ProgressReporter.reportHttp")((input: ProgressReportHttpInput) =>
    Effect.sync(() => upsertTask(input, "http")),
  );

  const cancelHttp = Effect.fn("ProgressReporter.cancelHttp")((input: ProgressCancelHttpInput) =>
    Effect.sync(() => {
      const task = tasks.get(input.id);
      const owned =
        task?.attemptId === input.attemptId &&
        task.snapshot.threadId === input.threadId &&
        task.snapshot.source === "http" &&
        !isComplete(task.snapshot) &&
        task.snapshot.state !== "error";
      return { dismissed: owned && tasks.delete(input.id) };
    }),
  );

  const ingestTerminalOutput: ProgressReporterShape["ingestTerminalOutput"] = ({
    threadId,
    terminalId,
    chunk,
    pid,
  }) => {
    const parsed = parseTerminalProgressChunk(chunk);
    if (!parsed) return;
    const id = `term:${threadId}:${terminalId}`;
    const previous = tasks.get(id)?.snapshot;
    if (parsed.clear && !previous) return;
    upsertTask(
      {
        id,
        threadId,
        terminalId,
        pid: pid ?? null,
        label: parsed.label ?? previous?.label ?? "Terminal task",
        detail: parsed.detail ?? null,
        percent: parsed.percent,
        state: parsed.state,
        current: parsed.clear ? (previous?.total ?? null) : (parsed.current ?? null),
        total: parsed.total ?? null,
        unit: parsed.unit ?? null,
        ...(parsed.etaSeconds != null ? { etaSeconds: parsed.etaSeconds } : {}),
      },
      parsed.source,
    );
  };

  const listTasks = Effect.fn("ProgressReporter.listTasks")(function* (input: ProgressListInput) {
    const now = yield* Clock.currentTimeMillis;
    prune(now);
    if (input.includeHistory && input.threadId) return { tasks: history.list(input.threadId) };
    const visible = () =>
      [...tasks.values()].filter(
        ({ snapshot }) =>
          !input.threadId || snapshot.threadId === null || snapshot.threadId === input.threadId,
      );
    const roots = new Set<number>();
    const needsSample = (row: ProgressLaneSnapshot) => {
      if (row.state === "completed" || !row.pid || row.pid < 1 || !Number.isSafeInteger(row.pid))
        return false;
      const sampled = DateTime.make(row.resources?.sampledAt ?? "");
      if (Option.isNone(sampled)) return true;
      const age = now - DateTime.toEpochMillis(sampled.value);
      return age < 0 || age >= 5000;
    };
    for (const { snapshot } of visible()) {
      if (isComplete(snapshot)) continue;
      for (const row of [snapshot, ...snapshot.lanes]) if (needsSample(row)) roots.add(row.pid!);
    }
    const samples = roots.size
      ? yield* sampleTrees(roots)
      : new Map<number, ProgressResourceUsage>();
    const enrich = (row: ProgressLaneSnapshot, tracker: Tracker) => {
      const usage = needsSample(row) ? (samples.get(row.pid!) ?? null) : row.resources;
      return withPeak(usage, tracker);
    };
    const result = visible().map(({ snapshot, build, lanes }) => {
      return summarizeBuild(
        {
          ...snapshot,
          resources: enrich(snapshot, build),
          lanes: snapshot.lanes.map((lane) => ({
            ...lane,
            resources: enrich(lane, lanes.get(lane.id)!),
          })),
        },
        build,
        now,
      );
    });
    return { tasks: result.toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt)) };
  });

  const dismissTask: ProgressReporterShape["dismissTask"] = (input) =>
    Effect.sync(() => ({ dismissed: tasks.delete(input.id) }));

  return {
    token,
    environmentFor,
    reportHttp,
    cancelHttp,
    ingestTerminalOutput,
    listTasks,
    dismissTask,
  } satisfies ProgressReporterShape;
});

export const layer = Layer.effect(ProgressReporterService, makeProgressReporterService());
