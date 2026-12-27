import type {
  ProgressDismissInput,
  ProgressListInput,
  ProgressListResult,
  ProgressReportHttpInput,
  ProgressTaskSnapshot,
} from "@t3tools/contracts/progress";
import {
  type EwmaRateState,
  parseTerminalProgressChunk,
  updateEwmaEta,
} from "@t3tools/shared/progressReporter";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { ServerConfig } from "../config.ts";

const MAX_TASKS = 64;
const COMPLETED_TTL_MS = 60_000;
const STALE_ACTIVE_TTL_MS = 10 * 60_000;

interface InternalProgressTask {
  snapshot: ProgressTaskSnapshot;
  ewma: EwmaRateState | null;
  updatedAtMs: number;
}

export interface ProgressReporterShape {
  readonly token: string;
  readonly terminalEnvFor: (input: {
    readonly threadId: string;
    readonly terminalId: string;
  }) => Record<string, string>;
  readonly reportHttp: (input: ProgressReportHttpInput) => Effect.Effect<ProgressTaskSnapshot>;
  readonly ingestTerminalOutput: (input: {
    readonly threadId: string;
    readonly terminalId: string;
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

export const makeProgressReporterService = Effect.fn("ProgressReporterService.make")(function* () {
  const config = yield* ServerConfig;
  const clock = yield* Clock.Clock;
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  const token = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  const tasks = new Map<string, InternalProgressTask>();

  const prune = (nowMs: number) => {
    for (const [id, entry] of tasks) {
      const age = nowMs - entry.updatedAtMs;
      if (entry.snapshot.state === "completed" && age > COMPLETED_TTL_MS) {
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

  const upsertTask = (input: {
    readonly id: string;
    readonly threadId: string | null;
    readonly terminalId: string | null;
    readonly label: string;
    readonly detail: string | null;
    readonly percent: number | null;
    readonly state: ProgressTaskSnapshot["state"];
    readonly current: number | null;
    readonly total: number | null;
    readonly unit: string | null;
    readonly explicitEtaSeconds: number | null;
    readonly source: ProgressTaskSnapshot["source"];
  }): ProgressTaskSnapshot => {
    const nowMs = clock.currentTimeMillisUnsafe();
    const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    prune(nowMs);

    const existing = tasks.get(input.id);
    let ewma = existing?.ewma ?? null;
    let etaSeconds = input.explicitEtaSeconds;

    if (input.percent !== null && Number.isFinite(input.percent)) {
      const clamped = Math.max(0, Math.min(100, Math.round(input.percent * 10) / 10));
      const updated = updateEwmaEta(ewma, clamped, nowMs);
      ewma = updated.next;
      if (etaSeconds === null) {
        etaSeconds = updated.etaSeconds;
      }
    }

    const snapshot: ProgressTaskSnapshot = {
      id: input.id,
      threadId: input.threadId ?? existing?.snapshot.threadId ?? null,
      terminalId: input.terminalId ?? existing?.snapshot.terminalId ?? null,
      label: input.label || existing?.snapshot.label || "Task",
      detail: input.detail ?? existing?.snapshot.detail ?? null,
      percent:
        input.percent !== null && Number.isFinite(input.percent)
          ? Math.max(0, Math.min(100, Math.round(input.percent * 10) / 10))
          : input.state === "completed"
            ? 100
            : null,
      state: input.state,
      current: input.current ?? existing?.snapshot.current ?? null,
      total: input.total ?? existing?.snapshot.total ?? null,
      unit: input.unit ?? existing?.snapshot.unit ?? null,
      etaSeconds: input.state === "completed" ? 0 : etaSeconds,
      source: input.source,
      startedAt: existing?.snapshot.startedAt ?? nowIso,
      updatedAt: nowIso,
    };

    tasks.set(input.id, { snapshot, ewma, updatedAtMs: nowMs });
    return snapshot;
  };

  const terminalEnvFor: ProgressReporterShape["terminalEnvFor"] = ({ threadId, terminalId }) => ({
    AKCODE_PROGRESS: "1",
    T3CODE_PROGRESS_URL: `http://127.0.0.1:${config.port}/api/progress`,
    T3CODE_PROGRESS_TOKEN: token,
    AKCODE_THREAD_ID: threadId,
    AKCODE_TERMINAL_ID: terminalId,
  });

  const reportHttp: ProgressReporterShape["reportHttp"] = (input) =>
    Effect.sync(() => {
      const state =
        input.state ??
        (input.percent !== undefined && input.percent !== null && input.percent >= 100
          ? "completed"
          : input.percent !== undefined && input.percent !== null
            ? "normal"
            : "indeterminate");
      return upsertTask({
        id: input.id,
        threadId: input.threadId ?? null,
        terminalId: input.terminalId ?? null,
        label: input.label,
        detail: input.detail ?? null,
        percent: input.percent ?? null,
        state,
        current: input.current ?? null,
        total: input.total ?? null,
        unit: input.unit ?? null,
        explicitEtaSeconds: input.etaSeconds ?? null,
        source: "http",
      });
    });

  const ingestTerminalOutput: ProgressReporterShape["ingestTerminalOutput"] = ({
    threadId,
    terminalId,
    chunk,
  }) => {
    const parsed = parseTerminalProgressChunk(chunk);
    if (!parsed) return;
    const id = `term:${threadId}:${terminalId}`;
    if (parsed.clear) {
      const existing = tasks.get(id);
      if (existing) {
        upsertTask({
          id,
          threadId,
          terminalId,
          label: parsed.label ?? existing.snapshot.label,
          detail: existing.snapshot.detail,
          percent: 100,
          state: "completed",
          current: existing.snapshot.total ?? existing.snapshot.current,
          total: existing.snapshot.total,
          unit: existing.snapshot.unit,
          explicitEtaSeconds: 0,
          source: parsed.source,
        });
      }
      return;
    }
    upsertTask({
      id,
      threadId,
      terminalId,
      label: parsed.label ?? tasks.get(id)?.snapshot.label ?? "Terminal task",
      detail: parsed.detail ?? null,
      percent: parsed.percent,
      state: parsed.state,
      current: parsed.current ?? null,
      total: parsed.total ?? null,
      unit: parsed.unit ?? null,
      explicitEtaSeconds: parsed.etaSeconds ?? null,
      source: parsed.source,
    });
  };

  const listTasks: ProgressReporterShape["listTasks"] = (input) =>
    Effect.sync(() => {
      prune(clock.currentTimeMillisUnsafe());
      const all = [...tasks.values()]
        .map((entry) => entry.snapshot)
        .filter((task) => {
          if (!input.threadId) return true;
          return task.threadId === null || task.threadId === input.threadId;
        })
        .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return { tasks: all };
    });

  const dismissTask: ProgressReporterShape["dismissTask"] = (input) =>
    Effect.sync(() => ({ dismissed: tasks.delete(input.id) }));

  return {
    token,
    terminalEnvFor,
    reportHttp,
    ingestTerminalOutput,
    listTasks,
    dismissTask,
  } satisfies ProgressReporterShape;
});

export const layer = Layer.effect(ProgressReporterService, makeProgressReporterService());
