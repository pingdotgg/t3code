import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { forkParked } from "../serverActivation.ts";

/** Not a secret. The secret store is the one file store both the check and the descriptor reach. */
const UPTIME_HISTORY_SECRET = "environment-uptime";

// One slot per periodic save.
const SLOT_MILLIS = 5 * 60_000;
const SLOTS_PER_DAY = 288;
const HISTORY_DAYS = 3;
// 22 of 24 hours. A portable machine rarely stays awake that long; a restart or an update fits.
const ALWAYS_ON_SLOTS_PER_DAY = 264;

export const UptimeHistory = Schema.Struct({
  /** The first slot this server measured. Days before it are unknown, not offline. */
  since: Schema.Int,
  /** The slots (epoch time / five minutes) in which this machine answered, ascending. */
  slots: Schema.Array(Schema.Int),
});
export type UptimeHistory = typeof UptimeHistory.Type;

const slotOf = (nowMillis: number) => Math.floor(nowMillis / SLOT_MILLIS);

/** Marks the current slot as answered. Returns `history` itself when it already is. */
export function recordUptime(history: UptimeHistory | null, nowMillis: number): UptimeHistory {
  const slot = slotOf(nowMillis);
  if (history !== null && history.slots.at(-1) === slot) return history;
  const oldest = slot - SLOTS_PER_DAY * HISTORY_DAYS;
  // A slot after this one comes from a clock that moved back.
  const kept = (history?.slots ?? []).filter((recorded) => recorded >= oldest && recorded < slot);
  return { since: Math.min(history?.since ?? slot, slot), slots: [...kept, slot] };
}

/**
 * True when the machine answered for 22 hours in two of the last three days, false when it
 * missed that in two of them, undefined until two full days are measured. Two of three lets
 * one day of maintenance pass without a change. The current slot does not count: its save
 * may not have run yet, and the answer must not change when it does.
 */
export function classifyAlwaysOn(history: UptimeHistory, nowMillis: number): boolean | undefined {
  const end = slotOf(nowMillis);
  let on = 0;
  let off = 0;
  for (let day = 0; day < HISTORY_DAYS; day++) {
    const from = end - SLOTS_PER_DAY * (day + 1);
    if (from < history.since) break;
    const to = from + SLOTS_PER_DAY;
    const answered = history.slots.filter((slot) => slot >= from && slot < to).length;
    if (answered >= ALWAYS_ON_SLOTS_PER_DAY) on++;
    else off++;
  }
  return on >= 2 ? true : off >= 2 ? false : undefined;
}

const HistoryJson = Schema.fromJsonString(UptimeHistory);
const decodeHistory = Schema.decodeUnknownOption(HistoryJson);
const encodeHistory = Schema.encodeSync(HistoryJson);

const readHistory = (secrets: ServerSecretStore.ServerSecretStore["Service"]) =>
  secrets
    .get(UPTIME_HISTORY_SECRET)
    .pipe(Effect.map(Option.flatMap((bytes) => decodeHistory(new TextDecoder().decode(bytes)))));

/**
 * Saves that this machine answered now. A failed read or write loses one slot of 288; a
 * write after a failed read would replace the saved days with one slot.
 */
const saveUptime = Effect.fn("alwaysOn.saveUptime")(
  function* (secrets: ServerSecretStore.ServerSecretStore["Service"]) {
    const history = Option.getOrNull(yield* readHistory(secrets));
    const next = recordUptime(history, yield* Clock.currentTimeMillis);
    if (next === history) return;
    yield* secrets.set(UPTIME_HISTORY_SECRET, new TextEncoder().encode(encodeHistory(next)));
  },
  Effect.ignoreCause({ log: true }),
);

/** A running server counts as answering. A machine that sleeps saves nothing, and that leaves the gap. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    yield* forkParked(
      saveUptime(secrets).pipe(Effect.repeat(Schedule.spaced(Duration.millis(SLOT_MILLIS)))),
    );
  }),
);

export const readAlwaysOn = Effect.fn("alwaysOn.readAlwaysOn")(function* (
  secrets: ServerSecretStore.ServerSecretStore["Service"],
) {
  const history = yield* readHistory(secrets).pipe(Effect.orElseSucceed(Option.none));
  if (Option.isNone(history)) return undefined;
  return classifyAlwaysOn(history.value, yield* Clock.currentTimeMillis);
});
