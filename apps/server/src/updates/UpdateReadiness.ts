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
import * as ServerConfig from "../config.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerBrowser from "../preview/ServerBrowser.ts";
import { nextDueAt } from "../scheduledTasks/ScheduledTaskService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import { automaticUpdateTimers } from "./updateTimers.ts";

export class UpdateReadiness extends Context.Service<
  UpdateReadiness,
  {
    readonly blockers: (options: {
      readonly overdue: boolean;
      readonly final: boolean;
    }) => Effect.Effect<ReadonlyArray<string>>;
  }
>()("t3/updates/UpdateReadiness") {}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

const make = Effect.gen(function* () {
  const desktop = (yield* ServerConfig.ServerConfig).mode === "desktop";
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

  const idleBlocker = Effect.gen(function* () {
    const sinceClient = yield* backgroundPolicy.sinceLastClientInteraction;
    if (Duration.isLessThan(sinceClient, idlePeriod)) return recentUseDetail;
    if (!desktop) return;
    // The desktop app reports the OS idle time, which also covers use outside T3 Code's window.
    const host = yield* hostPower.snapshot;
    if (host.source !== "electron-main" || host.idleSeconds === null || host.stale) {
      return "Waiting for the desktop app to report idle time.";
    }
    if (Duration.isLessThan(Duration.seconds(host.idleSeconds), idlePeriod)) return recentUseDetail;
  });

  // A run can finish as it publishes a sign-in. Both sides must come from one snapshot.
  const work = Effect.fn("UpdateReadiness.work")(
    function* (overdue: boolean) {
      const waiting = yield* projections.getRecoveryThreadIds("waiting-work");
      const running = yield* projections.getRecoveryThreadIds("running-work");
      const background = overdue ? [] : yield* projections.getRecoveryThreadIds("background-work");
      const [workflows] = yield* sql<{ count: number }>`
        SELECT COUNT(*) AS count FROM workflow_runs WHERE status = 'running'
      `;
      return {
        waiting: waiting.length,
        running: running.length,
        background: background.length,
        workflows: workflows?.count ?? 0,
      };
    },
    sql.withTransaction,
    NodeSqliteClient.readOnly,
  );

  const scheduledSoon = Effect.gen(function* () {
    const next = yield* nextDueAt().pipe(Effect.provideService(SqlClient.SqlClient, sql));
    if (Option.isNone(next)) return false;
    const untilDue =
      DateTime.toEpochMillis(next.value) - DateTime.toEpochMillis(yield* DateTime.now);
    return untilDue <= Duration.toMillis(scheduledRunLookahead);
  });

  const blockers: UpdateReadiness["Service"]["blockers"] = Effect.fn("UpdateReadiness.blockers")(
    function* ({ overdue, final }) {
      // Inspect processes before SQLite, then include any terminal input accepted during the reads.
      const inspection = final && !overdue ? yield* terminals.inspectActivity : undefined;
      const scheduled = !overdue && (yield* scheduledSoon);
      const { waiting, running, background, workflows } = yield* work(overdue);
      const reasons: Array<string> = [];

      const idle = overdue ? undefined : yield* idleBlocker;
      if (idle !== undefined) reasons.push(idle);
      if (background > 0) {
        reasons.push(
          `${plural(background, "thread has", "threads have")} background work running.`,
        );
      }
      if (waiting > 0) {
        reasons.push(`${plural(waiting, "thread is", "threads are")} waiting for an answer.`);
      }
      if (running > 0) {
        reasons.push(`${plural(running, "thread is", "threads are")} working.`);
      }
      if (workflows > 0) {
        reasons.push(`${plural(workflows, "workflow is", "workflows are")} running.`);
      }
      if (scheduled) reasons.push("A scheduled task is due soon.");
      if ((yield* browser.activeRecordings) > 0) {
        reasons.push("A browser recording is running.");
      }
      if (!overdue) {
        const sessions = (yield* devices.state).sessions.length;
        if (sessions > 0) {
          reasons.push(`${plural(sessions, "device session is", "device sessions are")} open.`);
        }
        const busy = inspection
          ? yield* inspection.countBusy
          : (yield* terminals.listMetadata).filter((terminal) => terminal.hasRunningSubprocess)
              .length;
        if (busy > 0) {
          reasons.push(`${plural(busy, "terminal is", "terminals are")} running a command.`);
        }
      }
      return reasons;
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not check update readiness", { cause }).pipe(
        Effect.as(["Could not check update readiness."]),
      ),
    ),
  );

  return UpdateReadiness.of({ blockers });
});

export const layer = Layer.effect(UpdateReadiness, make);
