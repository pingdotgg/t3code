/**
 * A bubble's turns on the shared screen: work comes in short slices, and a bubble whose window
 * another one covered gets it back in front, or is told to look again.
 */
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { DesktopControlUnavailableError } from "@t3tools/contracts/desktopControl";
import { TandemListWindowsResult, type TandemWindow } from "@t3tools/contracts/tandemCoreTools";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import type { HelperInfo, HelperStep, TandemOp } from "./DesktopControl.ts";
import * as TandemQueue from "./TandemQueue.ts";

/** A slice is at most this many lines, and about this long. */
const SLICE_LINES = 4;
const SLICE_MS = 2000;
/** The user is idle once their mouse and keyboard were quiet this long. */
const IDLE_MS = 1000;
const IDLE_CHECK = Duration.millis(250);

const DROPPED: Readonly<Record<TandemQueue.DropReason, string>> = {
  corrected:
    "The user corrected this work, which stopped these actions. Their correction is your next message: read it and follow it.",
  popped: "The user no longer wants this work, so it was stopped. Do nothing more.",
  stopped:
    "The user stopped Tandem for this turn. Don't use it again until they send a new message.",
};
/** What a line says when the bubble's view of the screen no longer holds. */
export const LOOK_AGAIN =
  "Another Tandem bubble used the screen, and your window has since moved, changed or closed. Look at the screen again, then send only the lines that are left.";

const failDropped = (reason: TandemQueue.DropReason | undefined) =>
  Effect.fail(new DesktopControlUnavailableError({ reason: DROPPED[reason ?? "corrected"] }));

/** One tool call's use of the screen. */
export interface Turn {
  /**
   * Holds the screen from here on. False when this call was planned on a view of the screen that
   * another bubble has changed since. `fresh`: the next line does not depend on that view.
   */
  readonly take: (options: {
    readonly fresh: boolean;
  }) => Effect.Effect<boolean, DesktopControlUnavailableError>;
  /** Holds the screen for something that finds its own target, so no view is needed or gained. */
  readonly drive: Effect.Effect<void, DesktopControlUnavailableError>;
  /** Holds the screen to look at it, which is then the view this thread plans on. */
  readonly look: Effect.Effect<void, DesktopControlUnavailableError>;
  /** Splits lines so that a turn can end between them. */
  readonly slices: <A extends { readonly step: HelperStep }>(
    run: ReadonlyArray<A>,
  ) => ReadonlyArray<ReadonlyArray<A>>;
  /** After `lines` more lines: lets the next bubble in when this slice is over. */
  readonly pass: (lines: number) => Effect.Effect<void>;
  /** Whether this call may still act: false once the user corrected, popped or stopped it. */
  readonly allowed: Effect.Effect<boolean>;
  readonly check: Effect.Effect<void, DesktopControlUnavailableError>;
  /** The user took the mouse or keyboard back. */
  readonly interrupted: Effect.Effect<void>;
}

/** The screen isn't shared: everything runs whole and at once. */
const UNSHARED: Turn = {
  take: () => Effect.succeed(true),
  drive: Effect.void,
  look: Effect.void,
  slices: (run) => [run],
  pass: () => Effect.void,
  allowed: Effect.succeed(true),
  check: Effect.void,
  interrupted: Effect.void,
};

/** The tool call this work is part of, for tools that make several desktop calls of their own. */
const Call = Context.Reference<
  | {
      readonly threadId: ThreadId;
      /** How often the thread had been dropped when the call began. */
      readonly drops: number;
      /** It holds the screen already, for a step that must stay whole. */
      readonly holds: boolean;
    }
  | undefined
>("t3/desktopControl/TandemTurns/Call", { defaultValue: () => undefined });

type Place = Pick<TandemWindow, "windowId" | "title" | "bounds">;

const ListedWindows = Schema.Struct({ result: TandemListWindowsResult });
const decodeWindows = Schema.decodeUnknownOption(ListedWindows);
const isDone = Schema.is(Schema.Struct({ result: Schema.Struct({ ok: Schema.Literal(true) }) }));

const samePlace = (window: TandemWindow, place: Place) =>
  window.windowId === place.windowId &&
  window.title === place.title &&
  !window.minimized &&
  window.bounds.x === place.bounds.x &&
  window.bounds.y === place.bounds.y &&
  window.bounds.width === place.bounds.width &&
  window.bounds.height === place.bounds.height;

/** Whether a key or button is held down after a step; a slice never ends while one is. */
const openAfter = (open: boolean, step: HelperStep) =>
  step.kind === "hold" ? true : step.kind === "release" ? false : open;

export const slicesOf = <A extends { readonly step: HelperStep }>(
  run: ReadonlyArray<A>,
): ReadonlyArray<ReadonlyArray<A>> => {
  const slices: Array<ReadonlyArray<A>> = [];
  let slice: Array<A> = [];
  let waits = 0;
  let held = false;
  run.forEach((line, index) => {
    const { step } = line;
    slice.push(line);
    held = openAfter(held, step);
    if (step.kind === "wait") waits += step.seconds * 1000;
    const next = run[index + 1]?.step;
    const drawing = next?.kind === "raster" && next.phase !== "stroke";
    if (!held && !drawing && (slice.length >= SLICE_LINES || waits >= SLICE_MS)) {
      slices.push(slice);
      slice = [];
      waits = 0;
    }
  });
  return slice.length === 0 ? slices : [...slices, slice];
};

/** What the turns need of the helper. */
interface Screen {
  readonly info: Effect.Effect<HelperInfo, DesktopControlUnavailableError>;
  readonly extended: (
    op: TandemOp,
    params: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<unknown, DesktopControlUnavailableError>;
  readonly cancelAct?: Effect.Effect<void>;
  readonly pointerHome?: Effect.Effect<void, DesktopControlUnavailableError>;
}

export const make = Effect.fn("TandemTurns.make")(function* (
  screen: Screen,
  /** The live session is on. */
  on: Effect.Effect<boolean>,
) {
  const found = yield* Effect.serviceOption(TandemQueue.TandemQueue);
  /** Threads whose last look still shows the screen, and the window the others were in. */
  const current = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());
  const places = yield* Ref.make<ReadonlyMap<ThreadId, Place | null>>(new Map());
  const paused = yield* Ref.make(false);

  const windows = screen.extended("list_windows", { limit: 100 }).pipe(
    Effect.map((reply) => Option.getOrUndefined(decodeWindows(reply))?.result.windows),
    Effect.orElseSucceed(() => undefined),
  );

  /** This thread is about to change what every other thread last saw. */
  const takesOver = Effect.fn("TandemTurns.takesOver")(function* (threadId: ThreadId) {
    const others = [...(yield* Ref.get(current))].filter((other) => other !== threadId);
    if (others.length === 0) return;
    const front = (yield* windows)?.find(({ frontmost }) => frontmost) ?? null;
    yield* Ref.update(places, (all) => {
      const next = new Map(all);
      for (const other of others) next.set(other, front);
      return next;
    });
    yield* Ref.update(current, (all) => new Set([...all].filter((one) => one === threadId)));
  });
  const sees = Effect.fn("TandemTurns.sees")(function* (threadId: ThreadId) {
    yield* Ref.update(current, (all) => new Set(all).add(threadId));
    yield* Ref.update(places, (all) => new Map([...all].filter(([one]) => one !== threadId)));
  });
  /** Puts the thread's window back in front; false when it is not as the thread last saw it. */
  const restore = Effect.fn("TandemTurns.restore")(function* (threadId: ThreadId) {
    const place = (yield* Ref.get(places)).get(threadId);
    if (place === undefined) return true;
    if (place === null) return false;
    const window = (yield* windows)?.find((one) => samePlace(one, place));
    if (window === undefined) return false;
    if (window.frontmost) return true;
    return yield* screen
      .extended("manage_window", { action: "focus", windowId: window.windowId })
      .pipe(
        Effect.map(isDone),
        Effect.orElseSucceed(() => false),
      );
  });
  /** After the user took over, the queue starts again only once they are idle. */
  const userIdle = Effect.fn("TandemTurns.userIdle")(function* (allowed: Effect.Effect<boolean>) {
    if (!(yield* Ref.get(paused))) return;
    yield* screen.info.pipe(
      Effect.map(({ userIdleMs }) => userIdleMs === undefined || userIdleMs >= IDLE_MS),
      Effect.orElseSucceed(() => true),
      Effect.flatMap((idle) => (idle ? Effect.succeed(true) : Effect.map(allowed, (on) => !on))),
      Effect.repeat({ until: (idle) => idle, schedule: Schedule.spaced(IDLE_CHECK) }),
    );
    if (yield* allowed) yield* Ref.set(paused, false);
  });

  if (Option.isSome(found) && screen.cancelAct !== undefined) {
    yield* found.value.onDrop(screen.cancelAct);
  }
  /** The user's pointer is borrowed. It goes home once no bubble waits, not between their slices. */
  const borrowed = yield* Ref.make(false);
  if (Option.isSome(found) && screen.pointerHome !== undefined) {
    const { pointerHome } = screen;
    yield* found.value.onFree(
      Effect.flatMap(Ref.getAndSet(borrowed, false), (away) =>
        away ? pointerHome.pipe(Effect.ignore) : Effect.void,
      ),
    );
  }

  /** Runs one tool call with its turns; nothing changes while the live session is off. */
  const use = Effect.fn("TandemTurns.use")(function* <A, E, R>(
    threadId: ThreadId | undefined,
    call: (turn: Turn) => Effect.Effect<A, E, R>,
  ): Effect.fn.Return<A, E | DesktopControlUnavailableError, R> {
    if (Option.isNone(found) || threadId === undefined || !(yield* on))
      return yield* call(UNSHARED);
    const queue = found.value;
    const within = yield* Call;
    const outer = within?.threadId === threadId ? within : undefined;
    const began = outer?.drops ?? (yield* queue.drops(threadId));
    const refused = yield* queue.refused(threadId);
    if (refused !== undefined) return yield* failDropped(refused);
    const allowed = Effect.map(queue.drops(threadId), (drops) => drops === began);
    const check = Effect.gen(function* () {
      if (!(yield* allowed)) return yield* failDropped(yield* queue.refused(threadId));
    });
    const nested = outer?.holds === true;

    const held = yield* Ref.make<{
      readonly lease: TandemQueue.Lease;
      readonly since: number;
      readonly lines: number;
    } | null>(null);
    const letGo = Effect.gen(function* () {
      const holding = yield* Ref.getAndSet(held, null);
      if (holding !== null) yield* queue.release(holding.lease);
    }).pipe(Effect.uninterruptible);
    const hold = Effect.gen(function* () {
      if (!nested && (yield* Ref.get(held)) === null) {
        yield* Effect.uninterruptibleMask((restoreMask) =>
          restoreMask(queue.acquire(threadId)).pipe(
            Effect.flatMap((lease) =>
              lease === undefined
                ? Effect.void
                : Effect.flatMap(Clock.currentTimeMillis, (since) =>
                    Ref.set(held, { lease, since, lines: 0 }),
                  ),
            ),
          ),
        );
      }
      yield* check;
      yield* userIdle(allowed);
      yield* check;
    });
    const turn: Turn = {
      take: Effect.fn("TandemTurns.take")(function* ({ fresh }) {
        yield* Ref.set(borrowed, true);
        const kept = nested || (yield* Ref.get(held)) !== null;
        yield* hold;
        if (kept && (yield* Ref.get(current)).has(threadId)) return true;
        yield* takesOver(threadId);
        if (!fresh && !(yield* restore(threadId))) return false;
        yield* sees(threadId);
        return true;
      }),
      drive: Effect.gen(function* () {
        yield* Ref.set(borrowed, true);
        yield* hold;
        yield* takesOver(threadId);
      }),
      look: Effect.gen(function* () {
        yield* hold;
        // Inside a planned step it looks for that step's target, in the window it was planned on.
        if (nested && (yield* Ref.get(places)).has(threadId)) {
          yield* takesOver(threadId);
          yield* restore(threadId);
        }
        yield* sees(threadId);
      }),
      slices: nested ? UNSHARED.slices : slicesOf,
      pass: Effect.fn("TandemTurns.pass")(function* (lines) {
        const holding = yield* Ref.get(held);
        if (holding === null) return;
        const done = holding.lines + lines;
        const now = yield* Clock.currentTimeMillis;
        yield* Ref.set(held, { ...holding, lines: done });
        if (done < SLICE_LINES && now - holding.since < SLICE_MS) return;
        if (yield* queue.othersWait) yield* letGo;
        else yield* Ref.set(held, { ...holding, since: now, lines: 0 });
      }),
      allowed,
      check,
      interrupted: Ref.set(paused, true),
    };
    return yield* call(turn).pipe(Effect.ensuring(letGo));
  });

  return { use };
});

/** The live session's queue, for a caller that shares the screen. */
const queueFor = Effect.fnUntraced(function* (
  threadId: ThreadId | undefined,
  on: Effect.Effect<boolean>,
) {
  const found = yield* Effect.serviceOption(TandemQueue.TandemQueue);
  return Option.isNone(found) || threadId === undefined || !(yield* on)
    ? undefined
    : { queue: found.value, threadId };
});

/**
 * One tool call that acts several times: each step, such as finding a target and clicking it, is one
 * slice. A step that answers false is the last, and once the call is dropped no later one acts.
 */
export const wholeSteps = Effect.fn("TandemTurns.wholeSteps")(function* <E, R>(
  caller: ThreadId | undefined,
  on: Effect.Effect<boolean>,
  steps: ReadonlyArray<Effect.Effect<boolean, E, R>>,
) {
  const shared = yield* queueFor(caller, on);
  if (shared === undefined) {
    for (const step of steps) if (!(yield* step)) return;
    return;
  }
  const { queue, threadId } = shared;
  const drops = yield* queue.drops(threadId);
  const run = Effect.fnUntraced(function* (from: number) {
    for (const [offset, step] of steps.slice(from).entries()) {
      // Dropped while it waited: the step's own calls are refused and say why.
      const more = yield* step.pipe(Effect.provideService(Call, { threadId, drops, holds: true }));
      if (!more) return steps.length;
      if (yield* queue.othersWait) return from + offset + 1;
    }
    return steps.length;
  });
  let next = 0;
  while (next < steps.length) {
    const from = next;
    next = yield* Effect.acquireUseRelease(
      queue.acquire(threadId),
      () => run(from),
      (lease) => (lease === undefined ? Effect.void : queue.release(lease)),
    );
  }
});
