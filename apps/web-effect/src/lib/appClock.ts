import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { Atom, AtomRegistry } from "effect/reactivity";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { UiAtom } from "effect/ui";

const TICK = "30 seconds";

/**
 * The time as an ISO string, which views decide ages, wake-ups and relative times from, so their
 * `update` and `view` stay pure functions of what they read. `layer` keeps it on Effect's clock;
 * until it is built, it holds the time the page loaded.
 */
const nowAtom = Atom.make(new Date().toISOString()).pipe(Atom.keepAlive);

export const AppClock = UiAtom.share(nowAtom, { name: "AppClock", schema: Schema.String });

/** `AppClock` in milliseconds, for a view that reads it. */
export const appClockMs = (iso: string) => Date.parse(iso);

const now = Effect.map(Clock.currentTimeMillis, (ms) => new Date(ms).toISOString());

/** Sets `AppClock` from Effect's clock as it builds, then every half minute. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* AtomRegistry.AtomRegistry;
    registry.set(nowAtom, yield* now);
    yield* Stream.fromSchedule(Schedule.spaced(TICK)).pipe(
      Stream.runForEach(() => Effect.map(now, (iso) => registry.set(nowAtom, iso))),
      Effect.forkScoped,
    );
  }),
);
