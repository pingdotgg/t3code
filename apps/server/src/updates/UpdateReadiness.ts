import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import { nextDueAt } from "../scheduledTasks/ScheduledTaskService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { automaticUpdateTimers } from "./updateTimers.ts";

/**
 * `harness` replaces provider CLIs in place; `restart` restarts this server, which also ends
 * terminals, recordings, and device sessions.
 */
export type UpdateKind = "harness" | "restart";

export type UpdateBlockerKind =
  | "running-work"
  | "waiting-work"
  | "background-work"
  | "workflow"
  | "scheduled-task"
  | "terminal"
  | "recording"
  | "device-session"
  | "recent-use"
  | "unknown";

export interface UpdateBlocker {
  readonly kind: UpdateBlockerKind;
  /** Plain English for logs and the waiting-update notice. */
  readonly detail: string;
}

export interface UpdateReadinessResult {
  readonly ready: boolean;
  readonly blockers: ReadonlyArray<UpdateBlocker>;
}

export interface UpdateCheckOptions {
  /**
   * The update has waited past its deadline. Idle time, terminals, devices, background work, and
   * scheduled tasks stop counting; running or starting turns, recordings, and a question or
   * sign-in the user may be answering still do.
   */
  readonly overdue?: boolean;
  /**
   * The check right before the point of no return: signals that are cached for cheap timer passes
   * (terminal commands) are read fresh.
   */
  readonly final?: boolean;
}

/**
 * The one answer to "is it safe to update now, and if not, why". Every read comes from the
 * place that owns the state; a failed read is a blocker, never a guess that nothing runs.
 */
export class UpdateReadiness extends Context.Service<
  UpdateReadiness,
  {
    readonly check: (
      kind: UpdateKind,
      options?: UpdateCheckOptions,
    ) => Effect.Effect<UpdateReadinessResult>;
  }
>()("t3/updates/UpdateReadiness") {}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

const make = Effect.gen(function* () {
  const backgroundPolicy = yield* BackgroundPolicy.BackgroundPolicy;
  const hostPower = yield* HostPowerMonitor.HostPowerMonitor;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const terminals = yield* TerminalManager.TerminalManager;
  const browser = yield* ServerBrowser.ServerBrowser;
  const devices = yield* DeviceService.DeviceService;
  const sql = yield* SqlClient.SqlClient;
  const { idlePeriod, scheduledRunLookahead } = yield* automaticUpdateTimers;
  const idleMinutes = Duration.toMinutes(idlePeriod);
  const recentUseDetail = `T3 Code was used in the last ${
    Number.isInteger(idleMinutes)
      ? plural(idleMinutes, "minute", "minutes")
      : plural(Math.round(Duration.toSeconds(idlePeriod)), "second", "seconds")
  }.`;

  const unknown = (what: string) => (cause: unknown) =>
    Effect.logWarning(`Update readiness could not read ${what}`, { cause }).pipe(
      Effect.as<ReadonlyArray<UpdateBlocker>>([
        { kind: "unknown", detail: `Could not check ${what}.` },
      ]),
    );

  const threadsIn = (kind: ProjectionStore.ProjectionRecoveryKind) =>
    projections.getRecoveryThreadIds(kind).pipe(Effect.map((ids) => new Set(ids).size));

  const sinceLastUse = Effect.gen(function* () {
    const sinceClient = yield* backgroundPolicy.sinceLastClientInteraction;
    // The desktop app reports the OS idle time, which also covers use outside T3 Code's window.
    const host = yield* hostPower.snapshot;
    return host.source === "electron-main" && host.idleSeconds !== null && !host.stale
      ? Duration.min(sinceClient, Duration.seconds(host.idleSeconds))
      : sinceClient;
  });

  const runBlockers = Effect.fn("UpdateReadiness.runBlockers")(
    function* (overdue: boolean, recentlyUsed: boolean) {
      const blockers: Array<UpdateBlocker> = [];
      if (!overdue) {
        const background = yield* threadsIn("background-work");
        if (background > 0) {
          blockers.push({
            kind: "background-work",
            detail: `${plural(background, "thread has", "threads have")} background work running.`,
          });
        }
      }
      const waiting = yield* threadsIn("waiting-work");
      // Past the deadline, a question or sign-in nobody has looked at for a while waits
      // through the restart.
      if (waiting > 0 && (!overdue || recentlyUsed)) {
        blockers.push({
          kind: "waiting-work",
          detail: `${plural(waiting, "thread is", "threads are")} waiting for an answer.`,
        });
      }
      // Last, so a turn started during the earlier reads is still seen.
      const running = yield* threadsIn("running-work");
      if (running > 0) {
        blockers.push({
          kind: "running-work",
          detail: `${plural(running, "thread is", "threads are")} working.`,
        });
      }
      return blockers;
    },
    Effect.catchCause(unknown("running threads")),
  );

  const workflowBlockers = sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count FROM workflow_runs WHERE status = 'running'
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.map(([row]): ReadonlyArray<UpdateBlocker> => {
      const count = row?.count ?? 0;
      return count === 0
        ? []
        : [
            {
              kind: "workflow",
              detail: `${plural(count, "workflow is", "workflows are")} running.`,
            },
          ];
    }),
    Effect.catchCause(unknown("workflows")),
  );

  const scheduledBlockers = Effect.gen(function* () {
    const next = yield* nextDueAt().pipe(Effect.provideService(SqlClient.SqlClient, sql));
    if (Option.isNone(next)) return [];
    const now = yield* DateTime.now;
    const untilDue = DateTime.toEpochMillis(next.value) - DateTime.toEpochMillis(now);
    return untilDue <= Duration.toMillis(scheduledRunLookahead)
      ? [{ kind: "scheduled-task" as const, detail: "A scheduled task is due soon." }]
      : [];
  }).pipe(Effect.catchCause(unknown("scheduled tasks")));

  const terminalBlockers = Effect.fn("UpdateReadiness.terminalBlockers")(
    function* (final: boolean) {
      const busy = final
        ? yield* terminals.countBusyNow
        : (yield* terminals.listMetadata).filter((terminal) => terminal.hasRunningSubprocess)
            .length;
      return busy === 0
        ? []
        : [
            {
              kind: "terminal" as const,
              detail: `${plural(busy, "terminal is", "terminals are")} running a command.`,
            },
          ];
    },
    Effect.catchCause(unknown("terminals")),
  );

  const sessionBlockers = Effect.fn("UpdateReadiness.sessionBlockers")(
    function* (overdue: boolean) {
      const blockers: Array<UpdateBlocker> = [];
      if ((yield* browser.activeRecordings) > 0) {
        blockers.push({ kind: "recording", detail: "A browser recording is running." });
      }
      if (overdue) return blockers;
      const sessions = (yield* devices.state).sessions.length;
      if (sessions > 0) {
        blockers.push({
          kind: "device-session",
          detail: `${plural(sessions, "device session is", "device sessions are")} open.`,
        });
      }
      return blockers;
    },
    Effect.catchCause(unknown("recordings and devices")),
  );

  const check: UpdateReadiness["Service"]["check"] = Effect.fn("UpdateReadiness.check")(
    function* (kind, options) {
      const overdue = options?.overdue === true;
      const restart = kind === "restart";
      // The process-table read is the one slow step, so it runs first; every read after it is a
      // SQLite round trip or in memory, and the caller hands off as soon as this returns.
      const terminal = restart && !overdue ? yield* terminalBlockers(options?.final === true) : [];
      const workflows = yield* workflowBlockers;
      // A task that runs more often than the lookahead is always due soon; slots that pass
      // during the restart run after boot, so past the deadline it stops holding the update.
      const scheduled = overdue ? [] : yield* scheduledBlockers;
      const idleFor = yield* sinceLastUse;
      const recentlyUsed = Duration.isLessThan(idleFor, idlePeriod);
      const runs = yield* runBlockers(overdue, recentlyUsed);
      const sessions = restart ? yield* sessionBlockers(overdue) : [];
      const blockers: Array<UpdateBlocker> = [
        ...(recentlyUsed && !overdue
          ? [{ kind: "recent-use" as const, detail: recentUseDetail }]
          : []),
        ...runs,
        ...workflows,
        ...scheduled,
        ...sessions,
        ...terminal,
      ];
      return { ready: blockers.length === 0, blockers };
    },
  );

  return UpdateReadiness.of({ check });
});

export const layer = Layer.effect(UpdateReadiness, make);
