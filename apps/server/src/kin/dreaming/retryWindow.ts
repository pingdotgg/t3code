import type { KinOrgId, KinRoutine, KinTriggerFired } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as MemoryCache from "../memory/MemoryCache.ts";
import * as TriggerInbox from "../triggers/KinTriggerInbox.ts";

export const dreamRoutines: ReadonlyArray<KinRoutine> = ["dream", "dream_full"];
export const DREAM_DRAIN_LIMIT = 100;

export const dreamSettings = Effect.fn("Dream.dreamSettings")(function* (orgId: KinOrgId) {
  const sql = yield* SqlClient.SqlClient;
  const cache = yield* MemoryCache.MemoryCache;
  const [row] = yield* sql<{
    fullRebuildWeekday: number;
    dream: string;
  }>`SELECT full_rebuild_weekday AS "fullRebuildWeekday", dream FROM kin_trigger_settings WHERE org_id = ${orgId} ORDER BY org_id`;
  return {
    timeZone: yield* cache.ownerTimeZone(orgId),
    fullRebuildWeekday: row?.fullRebuildWeekday ?? 0,
    dream: row?.dream ?? "03:00",
  };
});

export const dreamFireWindow = (
  fire: KinTriggerFired,
  config: Effect.Success<ReturnType<typeof dreamSettings>>,
) => {
  if (fire.payload.kind !== "time" || fire.payload.subject.type !== "routine") return;
  const { routine } = fire.payload.subject;
  if (routine !== "dream" && routine !== "dream_full") return;
  const due = DateTime.makeZonedUnsafe(Date.parse(fire.dueAt), { timeZone: config.timeZone });
  let cutoff = DateTime.setParts(due, { hour: 8, minute: 0, second: 0, millisecond: 0 });
  if (DateTime.toEpochMillis(cutoff) <= DateTime.toEpochMillis(due))
    cutoff = DateTime.add(cutoff, { days: 1 });
  return {
    ownerDate: DateTime.formatIsoDate(due),
    cutoff: DateTime.toEpochMillis(cutoff),
    full: routine === "dream_full",
    suppressed: routine === "dream" && DateTime.toParts(due).weekDay === config.fullRebuildWeekday,
  };
};

export const dreamRetryPending = Effect.fn("Dream.retryPending")(
  function* (orgId: KinOrgId, run: { ownerDate: string; status: string }, now: number) {
    if (run.status !== "failed") return false;
    const config = yield* dreamSettings(orgId);
    const inbox = yield* TriggerInbox.KinTriggerInbox;
    const pending = yield* inbox.listPending(orgId, DREAM_DRAIN_LIMIT, dreamRoutines);
    return pending.some((fire) => {
      const window = dreamFireWindow(fire, config);
      return (
        window !== undefined &&
        !window.suppressed &&
        window.ownerDate === run.ownerDate &&
        now < window.cutoff
      );
    });
  },
  Effect.provide(Layer.merge(MemoryCache.layer, TriggerInbox.layer)),
);
