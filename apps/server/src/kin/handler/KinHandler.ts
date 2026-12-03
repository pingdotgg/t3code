import { KinOrgId, KinTriggerFired, type KinTriggerFireId } from "@t3tools/contracts";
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
import { fireOpen, listPendingHandlerRows } from "../triggers/KinTriggerInbox.ts";
import { makeReminder } from "./kinds/reminder.ts";
import { makeTask } from "./kinds/task.ts";
import { GIVE_UP_MS } from "./stale.ts";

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

type FireError = { readonly _tag: string };
type Act = Effect.Effect<typeof Outcome.Type | undefined, FireError>;
type Prepared = { readonly act: Act | undefined; readonly title?: string };

interface Kind {
  readonly matches: (payload: KinTriggerFired["payload"]) => boolean;
  readonly prepare: (
    fire: KinTriggerFired,
    now: number,
  ) => Effect.Effect<Prepared | undefined, FireError>;
  readonly failureMessage: string;
  readonly stage?: (orgId: KinOrgId) => Effect.Effect<void, FireError>;
  readonly giveUp?: (
    fire: KinTriggerFired,
    now: number,
    permanent: boolean,
    title?: string,
  ) => Effect.Effect<void, FireError>;
  readonly checkAgainAt?: (fire: KinTriggerFired) => number;
}

const fireWarning = (fireId: KinTriggerFireId) =>
  Effect.logWarning("Kin handler could not process fire", { fireId });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const ticks = yield* Scheduler.Scheduler;
  const task = yield* makeTask;
  const kinds: ReadonlyArray<Kind> = [
    yield* makeReminder(),
    {
      ...task,
      prepare: (fire, now) => task.prepare(fire, now).pipe(Effect.map((act) => ({ act }))),
    },
  ];
  const drain = Effect.fn("KinHandler.drain")(
    function* (orgId: KinOrgId) {
      const now = yield* Clock.currentTimeMillis;
      for (const kind of kinds) if (kind.stage !== undefined) yield* kind.stage(orgId);
      let remaining = 100;
      let after: KinTriggerFireId | undefined;
      while (remaining > 0) {
        const fires = yield* listPendingHandlerRows(sql, orgId, now, remaining, after);
        if (fires.length === 0) break;
        after = fires.at(-1)?.fireId;
        const decoded = yield* Effect.forEach(fires, (row) =>
          decodeFire(row.payload).pipe(
            Effect.filterOrFail(
              (fire) => fire.orgId === orgId && fire.fireId === row.fireId,
              () => undefined,
            ),
            Effect.map((fire) => [{ row, fire }]),
            Effect.catch(() => fireWarning(row.fireId).pipe(Effect.as([]))),
          ),
        );
        for (const { row, fire } of decoded
          .flat()
          .sort(
            (a, b) =>
              a.row.receivedAt - b.row.receivedAt ||
              Date.parse(a.fire.dueAt) - Date.parse(b.fire.dueAt),
          )) {
          const payload = fire.payload;
          const kind = kinds.find(({ matches }) => matches(payload));
          if (kind === undefined) continue;
          const prepared = yield* Effect.result(kind.prepare(fire, now));
          const act: Act | undefined =
            prepared._tag === "Success" ? prepared.success?.act : Effect.fail(prepared.failure);
          if (act === undefined) continue;
          const attempted = yield* sql
            .withTransaction(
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
                const permanent = isPermanent(acted.failure);
                const terminal = permanent || now - dueAt > GIVE_UP_MS;
                if (terminal && kind.giveUp !== undefined)
                  yield* kind.giveUp(
                    fire,
                    now,
                    permanent,
                    prepared._tag === "Success" ? prepared.success?.title : undefined,
                  );
                const logger = terminal || attempts === 1 ? Effect.logWarning : Effect.logDebug;
                yield* logger(kind.failureMessage, {
                  orgId,
                  fireId: row.fireId,
                  cause: acted.failure,
                  failures: attempts,
                  disposition: terminal ? "consumed" : "retry",
                });
                const deadline = Math.min(
                  dueAt + GIVE_UP_MS + 1,
                  kind.checkAgainAt?.(fire) ?? Infinity,
                );
                const retryAt = Math.min(
                  now + Math.min(RETRY_MAX_MS, RETRY_FIRST_MS * 2 ** (attempts - 1)),
                  deadline > now ? deadline : Infinity,
                );
                const outcome = terminal
                  ? yield* encodeOutcome({
                      outcome: "failed",
                      reason: permanent ? "invalid data" : "time passed",
                    })
                  : null;
                yield* sql`UPDATE kin_trigger_inbox SET outcome_json = ${outcome}, attempts = ${attempts},
                consumed_at = ${terminal ? now : null}, retry_at = ${terminal ? null : retryAt}
                WHERE org_id = ${orgId} AND fire_id = ${row.fireId}`;
                return true;
              }),
            )
            .pipe(Effect.catch(() => fireWarning(row.fireId).pipe(Effect.as(false))));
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
