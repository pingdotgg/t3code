import { KinOrgId, KinTriggerFired, type KinTriggerFireId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { PersistenceDecodeError } from "../../persistence/Errors.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import { MINUTE_MS } from "../durations.ts";
import * as MemoryCache from "../memory/MemoryCache.ts";
import { fireOpen, retirementHeld } from "../triggers/KinTriggerInbox.ts";
import { makeReminder } from "./kinds/reminder.ts";
import { makeTask } from "./kinds/task.ts";

export class KinHandlerError extends Schema.TaggedError<KinHandlerError>()("KinHandlerError", {
  orgId: KinOrgId,
  cause: Schema.Defect(),
}) {}

export class KinHandler extends Context.Service<
  KinHandler,
  { readonly drain: (orgId: KinOrgId) => Effect.Effect<void, KinHandlerError> }
>()("t3/kin/handler/KinHandler") {}

const decodeFire = Schema.decodeUnknownEffect(Schema.fromJsonString(KinTriggerFired));
const Outcome = Schema.Struct({
  outcome: Schema.Literals(["queued", "posted", "skipped", "failed"]),
  reason: Schema.optional(Schema.String),
});
const encodeOutcome = Schema.encodeEffect(Schema.fromJsonString(Outcome));
const isDecodeError = Schema.is(PersistenceDecodeError);
const isPermanent = (error: unknown) => {
  let current = error;
  for (let depth = 0; depth < 8 && typeof current === "object" && current !== null; depth++) {
    if (Schema.isSchemaError(current) || isDecodeError(current)) return true;
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
};
const RETRY_FIRST_MS = MINUTE_MS;
const RETRY_MAX_MS = 15 * MINUTE_MS;

interface Pending {
  readonly payload: string;
  readonly fireId: KinTriggerFireId;
  readonly receivedAt: number;
  readonly attempts: number;
}

type TaskKind = Effect.Success<typeof makeTask>;
type Prepare = ReturnType<(Effect.Success<ReturnType<typeof makeReminder>> | TaskKind)["prepare"]>;
type PrepareError = Effect.Error<Prepare>;
type ActError = Effect.Error<NonNullable<Effect.Success<Prepare>>>;
type Act = Effect.Effect<typeof Outcome.Type | undefined, ActError>;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ticks = yield* Scheduler.Scheduler;
  const kinds: ReadonlyArray<{
    readonly matches: (payload: KinTriggerFired["payload"]) => boolean;
    readonly stage?: TaskKind["stage"];
    readonly prepare: (
      fire: KinTriggerFired,
      now: number,
    ) => Effect.Effect<Act | undefined, PrepareError>;
    readonly failureMessage: string;
    readonly terminal: (error: unknown, lateByMs: number) => boolean;
    readonly retryDeadline: (fire: KinTriggerFired) => number;
  }> = [yield* makeReminder(isPermanent), yield* makeTask];
  const drain = Effect.fn("KinHandler.drain")(
    function* (orgId: KinOrgId) {
      const now = yield* Clock.currentTimeMillis;
      for (const kind of kinds) if (kind.stage !== undefined) yield* kind.stage(orgId);
      let remaining = 100;
      let after: Pending | undefined;
      while (remaining > 0) {
        const fires: ReadonlyArray<Pending> = yield* sql<Pending>`
          SELECT i.payload_json AS payload, i.fire_id AS "fireId",
            i.received_at AS "receivedAt", i.attempts FROM kin_trigger_inbox i
          WHERE i.org_id = ${orgId} AND i.consumed_at IS NULL
            AND (i.retry_at IS NULL OR i.retry_at <= ${now})
            AND NOT ${retirementHeld(sql, sql`i`)}
            ${after === undefined ? sql`` : sql`AND (i.received_at, i.fire_id) > (${after.receivedAt}, ${after.fireId})`}
          ORDER BY i.received_at, i.fire_id LIMIT ${remaining}`.pipe(NodeSqliteClient.readOnly);
        if (fires.length === 0) break;
        after = fires.at(-1);
        const decoded = yield* Effect.forEach(fires, (row) =>
          decodeFire(row.payload).pipe(Effect.map((fire) => ({ row, fire }))),
        );
        for (const { row, fire } of decoded.toSorted(
          (a, b) =>
            a.row.receivedAt - b.row.receivedAt ||
            Date.parse(a.fire.dueAt) - Date.parse(b.fire.dueAt),
        )) {
          if (fire.orgId !== orgId || fire.fireId !== row.fireId) continue;
          const payload = fire.payload;
          const kind = kinds.find(({ matches }) => matches(payload));
          if (kind === undefined) continue;
          const prepared = yield* Effect.result(kind.prepare(fire, now));
          const act:
            | Effect.Effect<typeof Outcome.Type | undefined, ActError | PrepareError>
            | undefined =
            prepared._tag === "Success" ? prepared.success : Effect.fail(prepared.failure);
          if (act === undefined) continue;
          const attempted = yield* sql.withTransaction(
            Effect.gen(function* () {
              if (!(yield* fireOpen(sql, orgId, row.fireId))) return false;
              const [current] = yield* sql<{ attempts: number; retryAt: number | null }>`
                SELECT attempts, retry_at AS "retryAt" FROM kin_trigger_inbox
                WHERE org_id = ${orgId} AND fire_id = ${row.fireId}`;
              if (
                current?.attempts !== row.attempts ||
                (current.retryAt !== null && current.retryAt > now)
              )
                return false;
              // Roll back a failed act before recording its retry in the enclosing transaction.
              const acted = yield* sql.withTransaction(act).pipe(Effect.result);
              if (acted._tag === "Success") {
                if (acted.success === undefined) return false;
                yield* sql`UPDATE kin_trigger_inbox SET outcome_json = ${yield* encodeOutcome(acted.success)},
                  consumed_at = ${now}, retry_at = NULL
                  WHERE org_id = ${orgId} AND fire_id = ${row.fireId}`;
                return true;
              }
              const attempts = row.attempts + 1;
              const dueAt = Date.parse(fire.dueAt);
              const terminal = kind.terminal(acted.failure, now - dueAt);
              const logger = terminal || attempts === 1 ? Effect.logWarning : Effect.logDebug;
              yield* logger(kind.failureMessage, {
                orgId,
                fireId: row.fireId,
                cause: acted.failure,
                failures: attempts,
                disposition: terminal ? "consumed" : "retry",
              });
              const deadline = kind.retryDeadline(fire);
              const retryAt = Math.min(
                now + Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** (attempts - 1)),
                deadline > now ? deadline : Infinity,
              );
              const outcome = terminal
                ? yield* encodeOutcome({
                    outcome: "failed",
                    reason: isPermanent(acted.failure) ? "invalid data" : "time passed",
                  })
                : null;
              yield* sql`UPDATE kin_trigger_inbox SET outcome_json = ${outcome}, attempts = ${attempts},
                consumed_at = ${terminal ? now : null}, retry_at = ${terminal ? null : retryAt}
                WHERE org_id = ${orgId} AND fire_id = ${row.fireId}`;
              return true;
            }),
          );
          if (attempted) remaining--;
        }
      }
    },
    (effect, orgId) =>
      effect.pipe(Effect.mapError((cause) => new KinHandlerError({ orgId, cause }))),
  );
  yield* ticks.register(
    "kin-handler",
    Effect.gen(function* () {
      const orgs = yield* sql<{
        orgId: string;
      }>`SELECT org_id AS "orgId" FROM kin_orgs ORDER BY org_id`;
      for (const { orgId } of orgs)
        yield* drain(KinOrgId.make(orgId)).pipe(
          Effect.catch((cause) => Effect.logWarning("Kin handler tick failed", { orgId, cause })),
        );
    }).pipe(Effect.catch((cause) => Effect.logWarning("Kin handler scan failed", { cause }))),
  );
  return KinHandler.of({ drain });
});

export const layer = Layer.effect(KinHandler, make).pipe(Layer.provide(MemoryCache.layer));
