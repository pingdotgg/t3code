import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as UiAtom from "effect/ui/UiAtom";

import { DesktopBridgeRef } from "./desktop.ts";
import { onPopoutWindowsChange, openPopoutWindows } from "./ownerWindow.ts";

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

/**
 * apps/web's visibleClock: whether a window showing the app is visible. Desktop keeps this page
 * unthrottled while a thread pop-out is open, so it reads as visible even when its window is
 * minimized or hidden; the desktop says when it is.
 */
export const appVisible = Stream.unwrap(
  Effect.map(Effect.service(DesktopBridgeRef), (bridge) =>
    Stream.callback<boolean>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          let desktopHidden = false;
          const shown = (view: Window) => view.document.visibilityState === "visible";
          const update = () =>
            Queue.offerUnsafe(
              queue,
              ((typeof document === "undefined" || document.visibilityState === "visible") &&
                !desktopHidden) ||
                openPopoutWindows().some(shown),
            );
          const watched = new Set<Window>();
          const watchPopouts = () => {
            for (const popout of openPopoutWindows()) {
              if (watched.has(popout)) continue;
              watched.add(popout);
              popout.document.addEventListener("visibilitychange", update);
            }
            update();
          };
          if (typeof document !== "undefined") {
            document.addEventListener("visibilitychange", update);
          }
          const stopHidden =
            typeof bridge?.onWindowHiddenStateChange === "function"
              ? bridge.onWindowHiddenStateChange((hidden) => {
                  desktopHidden = hidden;
                  update();
                })
              : undefined;
          const stopPopouts = onPopoutWindowsChange(watchPopouts);
          watchPopouts();
          return () => {
            if (typeof document !== "undefined") {
              document.removeEventListener("visibilitychange", update);
            }
            for (const popout of watched) {
              popout.document.removeEventListener("visibilitychange", update);
            }
            stopHidden?.();
            stopPopouts();
          };
        }),
        (stop) => Effect.sync(stop),
      ),
    ).pipe(Stream.changes),
  ),
);

/**
 * Sets `AppClock` from Effect's clock as it builds, then every half minute while a window
 * showing the app is visible; a return to view sets it at once.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* AtomRegistry.AtomRegistry;
    const set = Effect.map(now, (iso) => registry.set(nowAtom, iso));
    yield* set;
    yield* appVisible.pipe(
      Stream.switchMap((visible) =>
        visible
          ? Stream.fromSchedule(Schedule.spaced(TICK)).pipe(Stream.prepend([0]))
          : Stream.empty,
      ),
      Stream.runForEach(() => set),
      Effect.forkScoped,
    );
  }),
);
