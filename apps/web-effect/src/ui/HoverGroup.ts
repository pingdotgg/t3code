import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

// apps/web's SharedTooltipProvider: every tooltip and hover card is one popup. The next opens at
// once while one shows or within 400ms of the last closing.
const REOPEN_WINDOW_MS = 400;
// How long a claim waits for its own popup to show before it lapses, as when the caller declines
// to open. A slow popup must keep its claim: one that lapses but still opens lets the next popup
// skip the hand-off and show beside it, which a loaded machine hit at 150ms.
const HANDOFF_MS = 1000;
// How long a claim waits for the popup it replaces to go. Two popups must never show at once, so
// this only guards against one that never reports, not a slow one: a loaded machine can take far
// longer than a frame to take the old popup down (apps/web's one popup swaps its content instead).
const REPLACED_GONE_MS = 2000;
// A loaded page paints slowly, and a popup needs a few frames to show; time alone can't tell that
// from a caller that declined, so a claim also outlasts this many painted frames.
const HANDOFF_FRAMES = 10;

/** Resolves after `count` painted frames; at once where nothing paints, as in a Play. */
const paintedFrames = (count: number) =>
  typeof requestAnimationFrame === "undefined"
    ? Effect.void
    : Effect.callback<void>((resume) => {
        let left = count;
        let handle = 0;
        const next = () => {
          left -= 1;
          if (left <= 0) resume(Effect.void);
          else handle = requestAnimationFrame(next);
        };
        handle = requestAnimationFrame(next);
        return Effect.sync(() => cancelAnimationFrame(handle));
      });

/**
 * What one popup needs to know of the shared one: another took it, holds it on its way, or waits
 * for it, so a popup closing now hands it straight on.
 */
export interface HoverGroupView {
  readonly replaced: boolean;
  readonly held: boolean;
  readonly queued: boolean;
}

const make = () => {
  let current: string | null = null;
  let shown = false;
  let traveling = false;
  let lastClosedAt = Number.NEGATIVE_INFINITY;
  const leaving = new Map<string, Deferred.Deferred<void>>();
  const waiting = new Set<string>();
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  const viewOf = (id: string): HoverGroupView => ({
    replaced: current !== null && current !== id,
    held: traveling && current !== null && current !== id,
    queued: waiting.size > (waiting.has(id) ? 1 : 0),
  });
  const release = (id: string) =>
    Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) => {
        const gone = leaving.get(id);
        leaving.delete(id);
        if (current === id) {
          current = null;
          shown = false;
          traveling = false;
          lastClosedAt = now;
          changed();
        }
        return gone === undefined ? Effect.void : Deferred.succeed(gone, undefined);
      }),
    );
  return {
    /** Whether a popup shows or closed within the reopen window, so the next skips its delay. */
    warm: Clock.currentTimeMillis.pipe(
      Effect.map(
        (now) => current !== null || (now >= lastClosedAt && now - lastClosedAt < REOPEN_WINDOW_MS),
      ),
    ),
    /**
     * `id` takes the shared popup: false while the pointer is on its way to another. The one it
     * replaces is told, and the claim resolves once that one has gone, so two never show at once.
     * A claim that doesn't show lapses, as when the caller declines to open.
     */
    claim: Effect.fnUntraced(function* (id: string) {
      if (traveling && current !== null && current !== id) return false;
      if (current === id) return true;
      const previous = current;
      const gone = previous === null ? undefined : yield* Deferred.make<void>();
      if (previous !== null && gone !== undefined) leaving.set(previous, gone);
      current = id;
      shown = false;
      traveling = false;
      changed();
      if (gone !== undefined) {
        yield* Deferred.await(gone).pipe(Effect.timeoutOption(REPLACED_GONE_MS));
        // Another claim took over while this one waited for the old popup to go.
        if (current !== id) return false;
      }
      yield* Effect.sleep(HANDOFF_MS).pipe(
        Effect.andThen(paintedFrames(HANDOFF_FRAMES)),
        Effect.andThen(
          Effect.suspend(() => (current === id && !shown ? release(id) : Effect.void)),
        ),
        Effect.forkDetach,
      );
      return true;
    }),
    /** `id`'s popup shows: its claim holds until it stops showing. */
    show: (id: string) =>
      Effect.sync(() => {
        if (current === id) shown = true;
      }),
    release,
    /**
     * The pointer set off toward `id`'s popup, or its trip ended. Synchronous: TrackHoverIntent
     * calls it from the `pointerleave` itself, before another popup's claim in the same event.
     */
    travel: (id: string, next: boolean) => {
      if (current !== id || traveling === next) return;
      traveling = next;
      changed();
    },
    /** `id`'s own view of the shared popup, only when it changes, while it shows or `waits`. */
    watch: (id: string, waits: boolean) =>
      Stream.callback<HoverGroupView>((queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const listener = () => Queue.offerUnsafe(queue, viewOf(id));
            listeners.add(listener);
            if (waits) {
              waiting.add(id);
              changed();
            } else listener();
            return listener;
          }),
          (listener) =>
            Effect.sync(() => {
              listeners.delete(listener);
              if (waits && waiting.delete(id)) changed();
            }),
        ),
      ).pipe(
        Stream.changesWith(
          (a, b) => a.replaced === b.replaced && a.held === b.held && a.queued === b.queued,
        ),
      ),
  };
};

/**
 * The app's one hover popup, which every tooltip and hover card claims, so at most one shows and
 * the pointer's trip toward it holds the others. Each popup listens only to its own view, so a
 * change re-renders only the popups it concerns. A fresh one by default; the app root and tests
 * provide their own with `layer`.
 */
export class HoverGroup extends Context.Reference<ReturnType<typeof make>>(
  "@t3tools/web-effect/ui/HoverGroup",
  { defaultValue: make },
) {
  static readonly layer = Layer.sync(HoverGroup, make);
}

/** Waits out `delay` unless the shared popup is warm, then claims it for `id`: false when held. */
export const ClaimHover = Command.make(
  "t3/ui/ClaimHover",
  { args: { id: Schema.String, delay: Schema.Number }, mode: "switch" },
  ({ id, delay }) =>
    Effect.gen(function* () {
      const group = yield* HoverGroup;
      if (delay > 0 && !(yield* group.warm)) yield* Effect.sleep(delay);
      return yield* group.claim(id);
    }),
);

/** The trip toward `id`'s popup started or ended, as the popup's own update learns it. */
export const TravelHover = Command.make(
  "t3/ui/TravelHover",
  { args: { id: Schema.String, traveling: Schema.Boolean } },
  ({ id, traveling }) =>
    Effect.gen(function* () {
      const group = yield* HoverGroup;
      group.travel(id, traveling);
      return Component.noop;
    }),
);

/**
 * `id`'s view while it shows, or waits for its turn. A showing popup holds its claim until the
 * stream stops, when it releases the shared popup.
 */
export const watchHover = (id: string, showing: boolean) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const group = yield* HoverGroup;
      if (!showing) return group.watch(id, true);
      yield* group.show(id);
      return group.watch(id, false).pipe(Stream.ensuring(group.release(id)));
    }),
  );

// Without a document, as on the server and in a Play, an element counts as still hovered.
const hovered = (id: string) =>
  typeof document === "undefined" || document.getElementById(id)?.matches(":hover") !== false;

/**
 * As `ClaimHover`, for a hover card whose trigger `over` the kit can't say the pointer left: after
 * a cold wait, the card claims the popup only if the pointer is still on `over`.
 */
export const ClaimHoverOver = Command.make(
  "t3/ui/ClaimHoverOver",
  {
    args: { id: Schema.String, delay: Schema.Number, over: Schema.NullOr(Schema.String) },
    mode: "switch",
  },
  ({ id, delay, over }) =>
    Effect.gen(function* () {
      const group = yield* HoverGroup;
      if (delay > 0 && !(yield* group.warm)) {
        yield* Effect.sleep(delay);
        if (over !== null && !hovered(over)) return "left" as const;
      }
      return (yield* group.claim(id)) ? ("opened" as const) : ("held" as const);
    }),
);

/** Whether the element with `id` is under the pointer, for a hover card handed back its turn. */
export const IsHovered = Command.make(
  "t3/ui/IsHovered",
  { args: { id: Schema.String } },
  ({ id }) =>
    Effect.sync(
      () =>
        typeof document !== "undefined" && document.getElementById(id)?.matches(":hover") === true,
    ),
);
