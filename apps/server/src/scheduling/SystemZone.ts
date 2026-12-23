import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

const CHECK_INTERVAL_MS = 60_000;

/** Node caches the system zone; deleting TZ, even when unset, makes it look again. */
function readSystemZone(): DateTime.TimeZone.Named {
  if (process.env.TZ === undefined) delete process.env.TZ;
  return DateTime.zoneMakeLocal();
}

/**
 * Tells a poller that its stored fixed-time runs may belong to another zone. Looking again
 * changes the zone of the whole process, so every scheduler that stores such runs needs one.
 */
export const make = () => {
  let settledId: string | null = null;
  let checkedAtMs = Number.NEGATIVE_INFINITY;
  return {
    /**
     * The system zone, when it is not the settled one. Looks once a minute, and always when
     * a run may be due. The first look always reports: the zone can change between starts.
     */
    changed: (nowMs: number, mayBeDue: boolean) =>
      Effect.sync(() => {
        if (!mayBeDue && Math.abs(nowMs - checkedAtMs) < CHECK_INTERVAL_MS) return null;
        const zone = readSystemZone();
        checkedAtMs = nowMs;
        return DateTime.zoneToString(zone) === settledId ? null : zone;
      }),
    /** Every stored run now follows `zone`. */
    settle: (zone: DateTime.TimeZone) =>
      Effect.sync(() => {
        settledId = DateTime.zoneToString(zone);
      }),
  };
};
