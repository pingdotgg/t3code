import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { UiAtom } from "effect/ui";

const TICK = "30 seconds";

/**
 * The time as an ISO string, which readers decide ages, wake-ups and snooze presets from, so their
 * `update` and `view` stay pure functions of what they read. The sidebar keeps it current with
 * `sidebarClockTicks`; until it first does, it holds the time the page loaded.
 */
const nowAtom = Atom.make(new Date().toISOString()).pipe(Atom.keepAlive);

export const SidebarClock = UiAtom.share(nowAtom, { name: "SidebarClock", schema: Schema.String });

const now = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString());

/** The time on Effect's clock now, then every half minute. */
export const sidebarClockTicks = Stream.fromEffect(now).pipe(
  Stream.concat(Stream.fromSchedule(Schedule.spaced(TICK)).pipe(Stream.mapEffect(() => now))),
);
