// @effect-diagnostics globalTimers:off globalDate:off - The tracker core runs in atom subscriptions and stream callbacks, outside an Effect runtime.
import type { EnvironmentId, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom } from "effect/reactivity";

import * as EnvironmentRegistry from "../connection/registry.ts";
import { visitThread, type VisitThreadInput } from "../operations/commands.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import * as EnvironmentSessions from "./environmentSessions.ts";
import * as EnvironmentShells from "./environmentShells.ts";
import { type AtomCommand, runAtomCommand } from "./runtime.ts";
import { selectThreadShell } from "./threadShell.ts";
import { claimThreadOpen, releaseThreadOpen } from "./threadSearch.ts";

// During an active turn the thread's updatedAt advances several times per
// second, and every server-side visit is a full command dispatch plus a
// broadcast to all shell subscribers.
export const VISIT_DISPATCH_THROTTLE_MS = 10_000;

const IDLE_TRACKER: Atom.Atom<void> = Atom.make(undefined).pipe(
  Atom.withLabel("thread-visit-tracker:idle"),
);

interface VisitedShell {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly updatedAt: string;
  readonly lastVisitedAt?: string | null | undefined;
  readonly opens?: { readonly openedAt: number } | null | undefined;
  readonly latestRun: { readonly completedAt: string | null } | null;
  /**
   * When a scheduled wake the user is looking at took effect. A wake later
   * than `updatedAt` is an update the server never sent, so the watermark
   * advances to it, and at once: leaving within the throttle would cancel
   * the dispatch and keep the thread marked Woke.
   */
  readonly wokeAt?: string | null | undefined;
}

export interface ThreadVisitTrackerOptions {
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<VisitedShell | null>;
  readonly sessionGenerationAtom: (environmentId: EnvironmentId) => Atom.Atom<number>;
  readonly visit: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: VisitThreadInput },
    unknown,
    unknown
  >;
  /**
   * Servers without visit tracking leave `lastVisitedAt` undefined; a client
   * that keeps its own watermark for them records the visit here instead.
   */
  readonly markLocalVisit?: (ref: ScopedThreadRef, visitedAt: string) => void;
  /**
   * Whether the user can see the thread right now. While false, nothing is
   * recorded; the open and the watermark catch up when it turns true.
   */
  readonly viewingAtom?: Atom.Atom<boolean>;
}

interface ThreadVisitTrackerHooks {
  readonly ref: ScopedThreadRef;
  readonly shell: () => VisitedShell | null;
  readonly sessionGeneration: () => number;
  readonly viewing: () => boolean;
  /** Sends the visit; `done` hears whether the server accepted it. */
  readonly send: (
    target: { readonly environmentId: EnvironmentId; readonly input: VisitThreadInput },
    done: (accepted: boolean) => void,
  ) => void;
  readonly markLocalVisit?: ((ref: ScopedThreadRef, visitedAt: string) => void) | undefined;
}

/**
 * The tracker both forms share. Starting it records the open; `update` runs whenever the shell,
 * the session generation or the viewing flag changes, and `stop` ends it.
 */
function startThreadVisitTracker(hooks: ThreadVisitTrackerHooks) {
  const { ref } = hooks;
  // Showing the thread is the open, whether or not its shell has arrived;
  // the shell only decides when the server hears about it.
  // Recorded even when the server cannot take opens, so recents follow
  // it. A palette pick already sent the open with its query.
  let openPending = claimThreadOpen(ref.environmentId, ref.threadId, Date.now());
  // Dedupe per watermark: the shell updates again before the command's echo
  // lands. It also keeps a mark-unread on the open thread sticky, since the
  // rewind leaves updatedAt untouched.
  let lastDispatchedUpdatedAt: string | null = null;
  let lastAcceptedUpdatedAt: string | null = null;
  let retryPending = false;
  let pendingOpenConfirmation: {
    readonly openedAtBefore: number | null;
    readonly alreadySeenBefore: boolean;
  } | null = null;
  let lastDispatchGeneration = hooks.sessionGeneration();
  let active = true;
  let lastDispatchAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clearTimer = () => {
    if (timer === undefined) return;
    clearTimeout(timer);
    timer = undefined;
  };

  const accept = (visitedAt: string) => {
    const visitedAtMs = Date.parse(visitedAt);
    if (Number.isNaN(visitedAtMs)) return;
    if (lastAcceptedUpdatedAt === null || visitedAtMs > Date.parse(lastAcceptedUpdatedAt))
      lastAcceptedUpdatedAt = visitedAt;
  };

  const openAdvanced = (currentShell: VisitedShell | null, openedAtBefore: number | null) => {
    const currentOpenedAt = currentShell?.opens?.openedAt ?? null;
    return (
      currentOpenedAt !== null && (openedAtBefore === null || currentOpenedAt > openedAtBefore)
    );
  };

  // A lost-ack open followed by a mark-unread looks like another device's open of an
  // older shell; only the server's rewind to 1ms before the latest completion tells them apart.
  const markedUnread = (currentShell: VisitedShell | null) => {
    const completedAt = currentShell?.latestRun?.completedAt;
    const lastVisitedAt = currentShell?.lastVisitedAt;
    return (
      completedAt != null &&
      lastVisitedAt != null &&
      Date.parse(lastVisitedAt) === Date.parse(completedAt) - 1
    );
  };

  const openConfirmedByShell = (
    currentShell: VisitedShell | null,
    baseline: { readonly openedAtBefore: number | null; readonly alreadySeenBefore: boolean },
    targetVisitedAtMs: number,
  ) =>
    openAdvanced(currentShell, baseline.openedAtBefore) ||
    (!baseline.alreadySeenBefore &&
      lastAcceptedUpdatedAt !== null &&
      Date.parse(lastAcceptedUpdatedAt) >= targetVisitedAtMs);

  const dispatch = (
    shell: VisitedShell,
    visitedAt: string,
    opened: boolean,
    requestVisitedAt = visitedAt,
  ) => {
    clearTimer();
    retryPending = false;
    if (opened) pendingOpenConfirmation = null;
    const visitedAtMs = Date.parse(visitedAt);
    const alreadySeenBefore =
      !Number.isNaN(visitedAtMs) &&
      ((lastAcceptedUpdatedAt !== null && Date.parse(lastAcceptedUpdatedAt) >= visitedAtMs) ||
        (shell.lastVisitedAt != null && Date.parse(shell.lastVisitedAt) >= visitedAtMs));
    const openedAtBefore = shell.opens?.openedAt ?? null;
    lastDispatchedUpdatedAt = visitedAt;
    lastDispatchAt = Date.now();
    lastDispatchGeneration = hooks.sessionGeneration();
    hooks.send(
      {
        environmentId: shell.environmentId,
        input: {
          threadId: shell.id,
          visitedAt: requestVisitedAt,
          ...(opened ? { opened: true } : {}),
        },
      },
      (accepted) => {
        if (!active) return;
        if (accepted) {
          accept(requestVisitedAt);
          return;
        }
        const currentShell = hooks.shell();
        const baseline = { openedAtBefore, alreadySeenBefore };
        const openConfirmed = !opened || openConfirmedByShell(currentShell, baseline, visitedAtMs);
        const watermarkConfirmed =
          lastAcceptedUpdatedAt !== null && Date.parse(lastAcceptedUpdatedAt) >= visitedAtMs;
        // Keep acceptance across a subsequent mark-unread, even if the ack was lost.
        if (openConfirmed && watermarkConfirmed) return;
        if (opened && openAdvanced(currentShell, openedAtBefore) && markedUnread(currentShell))
          return;
        if (lastDispatchedUpdatedAt !== visitedAt) return;
        if (opened && !openConfirmed) {
          openPending = true;
          pendingOpenConfirmation = baseline;
        }
        retryPending = true;
        onShell(currentShell);
      },
    );
  };

  const onShell = (shell: VisitedShell | null) => {
    clearTimer();
    if (shell === null) return;
    if (!hooks.viewing()) return;

    const shellUpdatedAtMs = Date.parse(shell.updatedAt);
    if (Number.isNaN(shellUpdatedAtMs)) return;
    const wokeAtMs = shell.wokeAt ? Date.parse(shell.wokeAt) : NaN;
    const wakeIsLatest = wokeAtMs > shellUpdatedAtMs;
    const visitedAt = wakeIsLatest && shell.wokeAt ? shell.wokeAt : shell.updatedAt;
    const updatedAtMs = wakeIsLatest ? wokeAtMs : shellUpdatedAtMs;
    if (shell.lastVisitedAt === undefined) {
      hooks.markLocalVisit?.(ref, visitedAt);
      return;
    }
    if (shell.lastVisitedAt) accept(shell.lastVisitedAt);
    if (
      openPending &&
      pendingOpenConfirmation !== null &&
      openAdvanced(shell, pendingOpenConfirmation.openedAtBefore)
    ) {
      openPending = false;
      pendingOpenConfirmation = null;
      if (markedUnread(shell)) retryPending = false;
    }
    if (
      retryPending &&
      lastAcceptedUpdatedAt !== null &&
      lastDispatchedUpdatedAt !== null &&
      Date.parse(lastAcceptedUpdatedAt) >= Date.parse(lastDispatchedUpdatedAt)
    ) {
      const dispatchedAtMs = Date.parse(lastDispatchedUpdatedAt);
      if (
        !openPending ||
        (pendingOpenConfirmation !== null &&
          openConfirmedByShell(shell, pendingOpenConfirmation, dispatchedAtMs))
      ) {
        openPending = false;
        pendingOpenConfirmation = null;
        retryPending = false;
      }
    }
    // A rejected visit waits for a new session, even if streaming changes the shell.
    if (retryPending && hooks.sessionGeneration() === lastDispatchGeneration) return;
    const elapsed = Date.now() - lastDispatchAt;
    if (retryPending && elapsed < VISIT_DISPATCH_THROTTLE_MS) {
      timer = setTimeout(() => onShell(hooks.shell()), VISIT_DISPATCH_THROTTLE_MS - elapsed);
      return;
    }
    // The open rides on the first visit the server hears, however late
    // the shell arrives, so it still counts toward search ranking.
    if (openPending) {
      openPending = false;
      pendingOpenConfirmation = null;
      const acceptedWatermark =
        lastAcceptedUpdatedAt !== null && Date.parse(lastAcceptedUpdatedAt) >= updatedAtMs
          ? lastAcceptedUpdatedAt
          : null;
      // Retry an open without replaying an accepted watermark over a subsequent mark-unread.
      dispatch(
        shell,
        acceptedWatermark ?? visitedAt,
        true,
        acceptedWatermark !== null && shell.lastVisitedAt != null ? shell.lastVisitedAt : visitedAt,
      );
      return;
    }
    const lastVisitedAtMs = shell.lastVisitedAt ? Date.parse(shell.lastVisitedAt) : NaN;
    if (!Number.isNaN(lastVisitedAtMs) && lastVisitedAtMs >= updatedAtMs) {
      // Already seen, so a later mark-unread stays sticky even when no open was sent.
      if (lastDispatchedUpdatedAt === null || Date.parse(lastDispatchedUpdatedAt) < updatedAtMs)
        lastDispatchedUpdatedAt = visitedAt;
      return;
    }
    if (
      !retryPending &&
      lastDispatchedUpdatedAt !== null &&
      Date.parse(lastDispatchedUpdatedAt) >= updatedAtMs
    )
      return;

    const completedAtMs = shell.latestRun?.completedAt
      ? Date.parse(shell.latestRun.completedAt)
      : NaN;
    const hasUnseenCompletion =
      !Number.isNaN(completedAtMs) &&
      (Number.isNaN(lastVisitedAtMs) || completedAtMs > lastVisitedAtMs);
    if (hasUnseenCompletion || wakeIsLatest || elapsed >= VISIT_DISPATCH_THROTTLE_MS) {
      dispatch(shell, visitedAt, false);
      return;
    }
    timer = setTimeout(
      () => dispatch(shell, visitedAt, false),
      VISIT_DISPATCH_THROTTLE_MS - elapsed,
    );
  };

  return {
    update: () => onShell(hooks.shell()),
    stop: () => {
      active = false;
      clearTimer();
      releaseThreadOpen(ref.environmentId, ref.threadId);
    },
  };
}

/**
 * While mounted and `viewingAtom` holds, a tracker counts as the user viewing the thread: mounting it
 * records one open (which also feeds search ranking), and every shell update
 * after that advances the visit watermark, throttled while a run streams.
 */
export function createThreadVisitTracker(options: ThreadVisitTrackerOptions) {
  const family = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) => {
      const registry = get.registry;
      const shellAtom = options.threadShellAtom(ref);
      const sessionGenerationAtom = options.sessionGenerationAtom(ref.environmentId);
      const { viewingAtom } = options;
      const tracker = startThreadVisitTracker({
        ref,
        shell: () => registry.get(shellAtom),
        sessionGeneration: () => registry.get(sessionGenerationAtom),
        viewing: () => viewingAtom === undefined || registry.get(viewingAtom),
        send: (target, done) => {
          void runAtomCommand(registry, options.visit, target, { reportFailure: false }).then(
            (result) => done(!AsyncResult.isFailure(result)),
          );
        },
        markLocalVisit: options.markLocalVisit,
      });
      get.addFinalizer(tracker.stop);
      // `subscribe`, not `get`: a rebuild would reset the open and throttle
      // state on every streaming tick.
      get.subscribe(shellAtom, tracker.update, { immediate: true });
      get.subscribe(sessionGenerationAtom, tracker.update);
      if (viewingAtom) get.subscribe(viewingAtom, tracker.update);
    }).pipe(Atom.withLabel(`thread-visit-tracker:${key}`));
  });
  return (ref: ScopedThreadRef | null) => (ref === null ? IDLE_TRACKER : family(threadKey(ref)));
}

/**
 * Whether the user can see the app right now, such as a visible, focused document. Without it
 * the open thread always counts as seen.
 */
export class ThreadViewing extends Context.Service<
  ThreadViewing,
  {
    /** The current value, then each change. */
    readonly changes: Stream.Stream<boolean>;
  }
>()("@t3tools/client-runtime/state/threadVisits/ThreadViewing") {}

/** The visit tracker as a service, for clients that read client-runtime without atoms. */
export class ThreadVisits extends Context.Service<
  ThreadVisits,
  {
    /**
     * While this runs, the user is viewing the thread: it records one open, then advances the
     * visit watermark with each shell update, throttled while a run streams, and only while
     * `ThreadViewing` holds.
     */
    readonly track: (ref: ScopedThreadRef) => Effect.Effect<never>;
  }
>()("@t3tools/client-runtime/state/threadVisits") {}

const sameValue = <A>(left: A, right: A) => left === right;

const make = Effect.gen(function* () {
  const shells = yield* EnvironmentShells.EnvironmentShells;
  const sessions = yield* EnvironmentSessions.EnvironmentSessions;
  const viewing = yield* Effect.serviceOption(ThreadViewing);
  const context = yield* Effect.context<
    EnvironmentRegistry.EnvironmentRegistry | SecureRandom.SecureRandom
  >();
  const registry = Context.get(context, EnvironmentRegistry.EnvironmentRegistry);
  return ThreadVisits.of({
    track: Effect.fn("ThreadVisits.track")(function* (ref) {
      const latest = {
        shell: null as VisitedShell | null,
        generation: 0,
        viewing: Option.isNone(viewing),
      };
      const tracker = startThreadVisitTracker({
        ref,
        shell: () => latest.shell,
        sessionGeneration: () => latest.generation,
        viewing: () => latest.viewing,
        // Detached like the atom command: leaving the thread does not cancel a visit in flight.
        // A cached shell can arrive before the socket does. Sending then would fail and park the
        // open until the throttle passes, so the visit waits for the environment's session.
        send: (target, done) => {
          Effect.runForkWith(context)(
            sessions
              .transportSession(target.environmentId)
              .pipe(
                Stream.filter(Option.isSome),
                Stream.runHead,
                Effect.andThen(registry.run(target.environmentId, visitThread(target.input))),
              ),
          ).addObserver((exit) => done(Exit.isSuccess(exit)));
        },
      });
      const follow = <A>(stream: Stream.Stream<A>, set: (value: A) => void) =>
        stream.pipe(
          Stream.changesWith(sameValue),
          Stream.runForEach((value) =>
            Effect.sync(() => {
              set(value);
              tracker.update();
            }),
          ),
        );
      return yield* Effect.all(
        [
          follow(
            shells
              .changes(ref.environmentId)
              .pipe(
                Stream.map((state) => selectThreadShell(Option.getOrNull(state.snapshot), ref)),
              ),
            (shell) => {
              latest.shell = shell;
            },
          ),
          follow(sessions.sessionGeneration(ref.environmentId), (generation) => {
            latest.generation = generation;
          }),
          Option.match(viewing, {
            onNone: () => Effect.void,
            onSome: (service) =>
              follow(service.changes, (value) => {
                latest.viewing = value;
              }),
          }),
        ],
        { concurrency: "unbounded", discard: true },
      ).pipe(Effect.andThen(Effect.never), Effect.ensuring(Effect.sync(tracker.stop)));
    }),
  });
});

export const layer = Layer.effect(ThreadVisits, make);
