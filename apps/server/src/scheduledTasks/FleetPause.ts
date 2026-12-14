import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  OrchestratorMcpFleetPauseHoldResult,
  OrchestratorMcpFleetPausesResult,
  type OrchestratorMcpFleetPause,
  type OrchestratorMcpFleetPauseInput,
  type OrchestratorMcpFleetPauseResult,
} from "@t3tools/contracts/orchestratorMcp";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { peerFailureLogContext } from "../peer/PeerFailure.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import { forkParked } from "../serverActivation.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

/** Outstanding pauses are retried this often; with none outstanding a pass reads one table. */
const RECONCILE_INTERVAL = Duration.minutes(1);
/** How long a starting machine waits to hear of pauses before it starts its due tasks anyway. */
const STARTUP_RECONCILE_LIMIT = Duration.seconds(30);

interface PauseRow {
  readonly pause_id: string;
  readonly requested_at: string;
  readonly reason: string | null;
  readonly resumed_at: string | null;
}

interface HostRow {
  readonly pause_id: string;
  readonly environment_id: string;
  readonly label: string;
  readonly exempt: number;
  readonly verified_at: string | null;
  readonly released_at: string | null;
  readonly enabled_tasks: number | null;
  readonly checked_at: string | null;
  readonly error: string | null;
}

const failure = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

/**
 * A pause of every scheduled task on a set of machines that outlives their connection. This
 * machine pushes each machine's pause to it and counts it verified only when that machine's own
 * scheduler answers that nothing can start there. A machine that was offline learns of it from
 * its links when it returns, before it starts due tasks.
 */
export class FleetPause extends Context.Service<
  FleetPause,
  {
    readonly handle: (
      input: OrchestratorMcpFleetPauseInput,
    ) => Effect.Effect<OrchestratorMcpFleetPauseResult, OrchestratorMcpFailure>;
    /** The pauses `forEnvironmentId` has to hold, and those it has to release. */
    readonly pausesFor: (
      forEnvironmentId: EnvironmentId,
    ) => Effect.Effect<ReadonlyArray<{ readonly pauseId: string; readonly held: boolean }>>;
    /** Applies what linked machines asked of this one, then retries what this one asked of them. */
    readonly reconcile: Effect.Effect<void>;
    readonly start: Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/scheduledTasks/FleetPause") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const links = yield* PeerLinks.PeerLinks;
  const client = yield* PeerMcpClient.PeerMcpClient;
  const random = yield* SecureRandom.SecureRandom;
  const tasks = yield* ScheduledTaskService.ScheduledTaskService;
  const hereId = yield* ServerEnvironment.ServerEnvironmentIdentity.pipe(
    Effect.flatMap((identity) => identity.getEnvironmentId),
  );

  yield* sql`
    CREATE TABLE IF NOT EXISTS fleet_pauses (
      pause_id TEXT PRIMARY KEY,
      requested_at TEXT NOT NULL,
      reason TEXT,
      resumed_at TEXT
    )
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS fleet_pause_hosts (
      pause_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      label TEXT NOT NULL,
      exempt INTEGER NOT NULL DEFAULT 0,
      verified_at TEXT,
      released_at TEXT,
      enabled_tasks INTEGER,
      checked_at TEXT,
      error TEXT,
      PRIMARY KEY (pause_id, environment_id)
    )
  `;

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const toPause = (pause: PauseRow, hosts: ReadonlyArray<HostRow>): OrchestratorMcpFleetPause => ({
    pauseId: pause.pause_id,
    requestedAt: pause.requested_at as OrchestratorMcpFleetPause["requestedAt"],
    reason: pause.reason,
    resumedAt: pause.resumed_at as OrchestratorMcpFleetPause["resumedAt"],
    hosts: hosts.map((host) => ({
      environmentId: host.environment_id as EnvironmentId,
      label: host.label,
      state: host.exempt === 1 ? "exempt" : host.verified_at === null ? "pending" : "verified",
      verifiedAt: host.verified_at as OrchestratorMcpFleetPause["requestedAt"] | null,
      enabledTasks: host.enabled_tasks,
      checkedAt: host.checked_at as OrchestratorMcpFleetPause["requestedAt"] | null,
      error: host.error,
    })),
  });

  const latest = Effect.gen(function* () {
    const [pause] = yield* sql<PauseRow>`
      SELECT pause_id, requested_at, reason, resumed_at FROM fleet_pauses
      ORDER BY requested_at DESC, rowid DESC LIMIT 1`;
    if (pause === undefined) return { pause: null };
    const hosts = yield* sql<HostRow>`
      SELECT * FROM fleet_pause_hosts WHERE pause_id = ${pause.pause_id}
      ORDER BY label, environment_id`;
    return { pause: toPause(pause, hosts) };
  }).pipe(Effect.orDie);

  const record = (
    pauseId: string,
    environmentId: string,
    patch: {
      readonly verifiedAt?: string;
      readonly releasedAt?: string;
      readonly enabledTasks?: number;
      readonly error: string | null;
    },
    at: string,
  ) => sql`
    UPDATE fleet_pause_hosts SET
      verified_at = COALESCE(${patch.verifiedAt ?? null}, verified_at),
      released_at = COALESCE(${patch.releasedAt ?? null}, released_at),
      enabled_tasks = COALESCE(${patch.enabledTasks ?? null}, enabled_tasks),
      checked_at = ${at}, error = ${patch.error}
    WHERE pause_id = ${pauseId} AND environment_id = ${environmentId}`;

  // The machine's own answer, read back after it applied the change, is the only proof.
  const holdOn = (environmentId: string, pauseId: string, held: boolean) =>
    environmentId === hereId
      ? tasks.holdFleetPause({ pauseId, held }).pipe(
          Effect.map((answer) => ({ pauseId, held, enabledTasks: answer.startableTasks })),
          Effect.mapError((error) => error.message),
        )
      : client
          .callIfAvailable({
            environmentId: environmentId as EnvironmentId,
            tool: "t3_fleet_pause_hold",
            arguments: { pauseId, held },
            limits: PeerMcpClient.READ_ONLY_PEER_LIMITS,
            success: OrchestratorMcpFleetPauseHoldResult,
          })
          .pipe(
            Effect.timeoutOption(PeerMcpClient.PEER_READ_TIMEOUT),
            Effect.mapError((error) => error.message),
            Effect.flatMap((answer) =>
              Option.isNone(answer)
                ? Effect.fail("It did not answer in time.")
                : Option.isNone(answer.value)
                  ? Effect.fail("It runs a version of T3.CodeShip without fleet pauses.")
                  : Effect.succeed(answer.value.value),
            ),
          );

  const pushOne = Effect.fn("FleetPause.pushOne")(function* (pause: PauseRow, host: HostRow) {
    const resuming = pause.resumed_at !== null;
    const answer = yield* holdOn(host.environment_id, pause.pause_id, !resuming).pipe(
      Effect.result,
    );
    const at = yield* nowIso;
    if (answer._tag === "Failure") {
      return yield* record(pause.pause_id, host.environment_id, { error: answer.failure }, at);
    }
    const enabledTasks = answer.success.enabledTasks;
    if (resuming) {
      return yield* record(
        pause.pause_id,
        host.environment_id,
        { releasedAt: at, enabledTasks, error: null },
        at,
      );
    }
    yield* record(
      pause.pause_id,
      host.environment_id,
      {
        ...(enabledTasks === 0 ? { verifiedAt: at } : {}),
        enabledTasks,
        error: enabledTasks === 0 ? null : `${enabledTasks} scheduled tasks can still start.`,
      },
      at,
    );
  });

  // A pause is outstanding while a machine it names has not confirmed it, or, once resumed, has not
  // confirmed the release. A machine whose pause was never verified before the resume is released
  // too, since it may have applied the pause without being able to say so.
  const pushOutstanding = Effect.gen(function* () {
    const pauses = yield* sql<PauseRow>`SELECT * FROM fleet_pauses`;
    for (const pause of pauses) {
      const hosts = yield* sql<HostRow>`
        SELECT * FROM fleet_pause_hosts WHERE pause_id = ${pause.pause_id} AND exempt = 0
          AND ${pause.resumed_at === null ? sql`verified_at IS NULL` : sql`released_at IS NULL`}`;
      yield* Effect.forEach(
        hosts,
        (host) =>
          pushOne(pause, host).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not push a fleet pause", {
                peer: host.environment_id,
                cause,
              }),
            ),
          ),
        { concurrency: "unbounded", discard: true },
      );
    }
  });

  const pausesFor: FleetPause["Service"]["pausesFor"] = (forEnvironmentId) =>
    sql<{ pause_id: string; resumed_at: string | null }>`
      SELECT p.pause_id, p.resumed_at FROM fleet_pauses p
      JOIN fleet_pause_hosts h ON h.pause_id = p.pause_id
      WHERE h.environment_id = ${forEnvironmentId} AND h.exempt = 0
        AND (p.resumed_at IS NULL OR h.released_at IS NULL)`.pipe(
      Effect.map((rows) =>
        rows.map((row) => ({ pauseId: row.pause_id, held: row.resumed_at === null })),
      ),
      Effect.orDie,
    );

  // Pulls from every link, so a returning machine needs only its own links to learn of a pause.
  const pullFromLinks = Effect.gen(function* () {
    if (!(yield* links.enabled)) return;
    const stored = yield* links.listStored;
    const now = yield* DateTime.now;
    yield* Effect.forEach(
      stored.filter((link) => DateTime.isGreaterThan(link.expiresAt, now)),
      (link) =>
        client
          .callIfAvailable({
            environmentId: link.environmentId,
            tool: "t3_fleet_pauses",
            arguments: { forEnvironmentId: hereId },
            limits: PeerMcpClient.READ_ONLY_PEER_LIMITS,
            success: OrchestratorMcpFleetPausesResult,
          })
          .pipe(
            Effect.timeoutOption(PeerMcpClient.PEER_READ_TIMEOUT),
            Effect.catch((error) =>
              Effect.logWarning("Could not pull fleet pauses from a linked machine", {
                peer: link.environmentId,
                ...peerFailureLogContext(error),
              }).pipe(Effect.as(Option.none())),
            ),
            Effect.flatMap((answer) =>
              Option.isSome(answer) && Option.isSome(answer.value)
                ? Effect.forEach(
                    answer.value.value.pauses,
                    (pause) => tasks.holdFleetPause(pause),
                    { discard: true },
                  )
                : Effect.void,
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not pull fleet pauses from a linked machine", {
                peer: link.environmentId,
                cause,
              }),
            ),
          ),
      { concurrency: "unbounded", discard: true },
    );
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Could not pull fleet pauses", { cause })),
  );

  const reconcile = pullFromLinks.pipe(
    Effect.andThen(pushOutstanding),
    Effect.catchCause((cause) => Effect.logWarning("Could not reconcile fleet pauses", { cause })),
    Effect.withSpan("FleetPause.reconcile"),
  );

  const handle: FleetPause["Service"]["handle"] = Effect.fn("FleetPause.handle")(function* (input) {
    if (input.action === "status") return yield* latest;
    const at = yield* nowIso;
    if (input.action === "resume") {
      const current = (yield* latest).pause;
      if (current === null || current.resumedAt !== null) {
        return yield* failure("No fleet pause is active.");
      }
      yield* sql`UPDATE fleet_pauses SET resumed_at = ${at} WHERE pause_id = ${current.pauseId}`.pipe(
        Effect.orDie,
      );
    } else {
      const targets = [...new Set(input.environmentIds ?? [])];
      const exempt = [...new Set(input.exemptEnvironmentIds ?? [])];
      if (targets.length === 0) return yield* failure("Name the machines to pause.");
      const overlap = targets.filter((id) => exempt.includes(id));
      if (overlap.length > 0) {
        return yield* failure(`A machine cannot be paused and exempt: ${overlap.join(", ")}.`);
      }
      const active = (yield* latest).pause;
      if (active !== null && active.resumedAt === null) {
        return yield* failure("A fleet pause is already active; resume it first.");
      }
      const stored = yield* links.listStored.pipe(Effect.orElseSucceed(() => []));
      const labels = new Map<string, string>([[hereId, "This machine"]]);
      for (const link of stored) labels.set(link.environmentId, link.label);
      const unknown = targets.filter((id) => !labels.has(id));
      if (unknown.length > 0) {
        return yield* failure(`These machines are not linked to this one: ${unknown.join(", ")}.`);
      }
      const pauseId = `fleet-pause:${yield* random.uuidV4()}`;
      yield* sql
        .withTransaction(
          Effect.gen(function* () {
            yield* sql`INSERT INTO fleet_pauses (pause_id, requested_at, reason)
                VALUES (${pauseId}, ${at}, ${input.reason ?? null})`;
            for (const id of targets) {
              yield* sql`INSERT INTO fleet_pause_hosts (pause_id, environment_id, label, exempt)
                  VALUES (${pauseId}, ${id}, ${labels.get(id) ?? id}, 0)`;
            }
            for (const id of exempt) {
              yield* sql`INSERT INTO fleet_pause_hosts (pause_id, environment_id, label, exempt)
                  VALUES (${pauseId}, ${id}, ${labels.get(id) ?? id}, 1)`;
            }
          }),
        )
        .pipe(Effect.orDie);
    }
    yield* pushOutstanding.pipe(Effect.orDie);
    return yield* latest;
  });

  // Launches are always released, whatever the pull did, so a machine never stays unable to run.
  const start = forkParked(
    pullFromLinks.pipe(
      Effect.timeoutOption(STARTUP_RECONCILE_LIMIT),
      Effect.ensuring(tasks.releaseLaunches),
      Effect.andThen(pushOutstanding),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not reconcile fleet pauses at startup", { cause }),
      ),
      Effect.andThen(
        reconcile.pipe(Effect.andThen(Effect.sleep(RECONCILE_INTERVAL)), Effect.forever),
      ),
    ),
  );

  return FleetPause.of({ handle, pausesFor, reconcile, start });
});

/** @public */
export const layer = Layer.effect(FleetPause, make);

/** Starts the reconcile loop with the server. */
export const layerWorker = Layer.effectDiscard(
  Effect.gen(function* () {
    const service = yield* FleetPause;
    const tasks = yield* ScheduledTaskService.ScheduledTaskService;
    // Held from before the scheduler first polls until this machine has asked its links for pauses.
    yield* tasks.holdLaunches;
    yield* service.start;
  }),
).pipe(Layer.provideMerge(layer));
