import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { latestResultCompletedAt } from "@t3tools/contracts/orchestrationV2";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import * as EnvironmentRegistry from "../connection/registry.ts";
import { visitThread, type VisitThreadInput } from "../operations/commands.ts";
import { parseThreadKey, threadKey } from "./entities.ts";
import * as EnvironmentSessions from "./environmentSessions.ts";
import * as EnvironmentShells from "./environmentShells.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { type AtomCommand, runAtomCommand } from "./runtime.ts";
import { type createEnvironmentThreadShellAtoms, selectThreadShell } from "./threadShell.ts";
import { threadWokeAt } from "./threadSettled.ts";
import { type ThreadOpenLedger, ThreadOpens } from "./threadSearch.ts";

// During an active turn the thread's updatedAt advances several times per
// second, and every server-side visit is a full command dispatch plus a
// broadcast to all shell subscribers. Unseen completions and wakes still send at once.
export const VISIT_DISPATCH_THROTTLE_MS = 60_000;
export const VISIT_RETRY_THROTTLE_MS = 10_000;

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
  readonly source?: Parameters<typeof latestResultCompletedAt>[0] | undefined;
  /**
   * When a wake the user is looking at took effect. Any wake newer than
   * `lastVisitedAt` bypasses the streaming throttle (and advances the watermark
   * when later than `updatedAt`) so leaving clears Woke cleanly.
   */
  readonly wokeAt?: string | null | undefined;
  readonly requestAt?: string | null | undefined;
}

export interface ThreadVisitTrackerOptions {
  readonly threadOpens: ThreadOpenLedger;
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

export interface ThreadNotifications {
  deliveredNotificationGroups(): Promise<string[]>;
  dismissReadNotifications(environmentId: string, threadId: string, readThrough: number): void;
}

const decodeNotificationGroup = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Tuple([EnvironmentId, ThreadId])),
);

export function subscribeReadNotifications(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly foregroundReturnsAtom: Atom.Atom<number>;
  readonly threadShellAtom: ThreadVisitTrackerOptions["threadShellAtom"];
  readonly native: ThreadNotifications | null;
}) {
  const { native, registry } = input;
  if (!native?.deliveredNotificationGroups) return () => {};
  const groups = Atom.make((get) => {
    get(input.foregroundReturnsAtom);
    return Effect.tryPromise({
      try: () => native.deliveredNotificationGroups(),
      catch: () => "notifications-unavailable" as const,
    });
  });
  const watch = Atom.make((get) => {
    const delivered = get(groups);
    if (!AsyncResult.isSuccess(delivered) || delivered.waiting) return;
    for (const key of new Set(delivered.value)) {
      const group = decodeNotificationGroup(key);
      if (Option.isNone(group)) continue;
      const [environmentId, threadId] = group.value;
      const shell = input.threadShellAtom({ environmentId, threadId });
      get.subscribe(
        Atom.map(shell, (value) => value?.lastVisitedAt),
        (visitedAt) => {
          if (visitedAt)
            native.dismissReadNotifications(environmentId, threadId, Date.parse(visitedAt));
        },
        { immediate: true },
      );
    }
  });
  return registry.mount(watch);
}

interface ThreadVisitTrackerHooks {
  readonly ref: ScopedThreadRef;
  readonly threadOpens: ThreadOpenLedger;
  readonly now: () => number;
  /** Runs `run` after `delayMs`; the returned function cancels it. */
  readonly schedule: (delayMs: number, run: () => void) => () => void;
  readonly shell: () => VisitedShell | null;
  readonly sessionGeneration: () => number;
  readonly viewing: () => boolean;
  /** Sends the visit; `done` hears whether the server accepted it. */
  readonly send: (
    target: { readonly environmentId: EnvironmentId; readonly input: VisitThreadInput },
    done: (accepted: boolean) => void,
    onInvoked?: (generation: number) => void,
    onCancelled?: () => void,
  ) => void;
  readonly markLocalVisit?: ((ref: ScopedThreadRef, visitedAt: string) => void) | undefined;
}

/**
 * The tracker both forms share. The first view records the open; `update` runs whenever the shell,
 * the session generation or the viewing flag changes, and `stop` ends it.
 */
function startThreadVisitTracker(hooks: ThreadVisitTrackerHooks) {
  const { ref } = hooks;
  let openPending = false;
  // Windows share the ledger, so one that never showed the thread must not claim or release it.
  let openClaimed = false;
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
  let cancelTimer: (() => void) | undefined;
  const clearTimer = () => {
    if (cancelTimer === undefined) return;
    cancelTimer();
    cancelTimer = undefined;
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
  // older shell; only the server's rewind to 1ms before the latest result tells them apart.
  const markedUnread = (currentShell: VisitedShell | null) => {
    const resultAt = currentShell?.source ? latestResultCompletedAt(currentShell.source) : null;
    const lastVisitedAt = currentShell?.lastVisitedAt;
    return (
      resultAt !== null &&
      lastVisitedAt != null &&
      Date.parse(lastVisitedAt) === resultAt.epochMilliseconds - 1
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
    lastDispatchAt = hooks.now();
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
      (generation) => {
        if (!active) return;
        lastDispatchAt = hooks.now();
        lastDispatchGeneration = generation;
      },
      () => {
        if (!active) return;
        if (lastDispatchedUpdatedAt !== visitedAt) return;
        lastDispatchedUpdatedAt = null;
        if (opened) {
          openPending = true;
          pendingOpenConfirmation = { openedAtBefore, alreadySeenBefore };
        }
      },
    );
  };

  const onShell = (shell: VisitedShell | null) => {
    clearTimer();
    if (!hooks.viewing()) return;
    // The first view is the open, even before the shell arrives or when the server cannot take
    // opens, so recents follow it. A palette pick already sent the open with its query.
    if (!openClaimed) {
      openClaimed = true;
      openPending = hooks.threadOpens.claim(ref.environmentId, ref.threadId, hooks.now());
    }
    if (shell === null) return;

    const shellUpdatedAtMs = Date.parse(shell.updatedAt);
    if (Number.isNaN(shellUpdatedAtMs)) return;
    const attentionAt =
      shell.requestAt && (!shell.wokeAt || shell.requestAt > shell.wokeAt)
        ? shell.requestAt
        : shell.wokeAt;
    const attentionAtMs = attentionAt ? Date.parse(attentionAt) : NaN;
    const visitedAt =
      attentionAt && attentionAtMs > shellUpdatedAtMs ? attentionAt : shell.updatedAt;
    const updatedAtMs = attentionAtMs > shellUpdatedAtMs ? attentionAtMs : shellUpdatedAtMs;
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
    const elapsed = hooks.now() - lastDispatchAt;
    if (retryPending && elapsed < VISIT_RETRY_THROTTLE_MS) {
      cancelTimer = hooks.schedule(VISIT_RETRY_THROTTLE_MS - elapsed, () => onShell(hooks.shell()));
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
    // A sent or accepted wake visit covers the wake before its echo lands,
    // so streaming in that window stays throttled.
    const seenAtMs = Math.max(
      Number.isNaN(lastVisitedAtMs) ? -Infinity : lastVisitedAtMs,
      lastAcceptedUpdatedAt === null ? -Infinity : Date.parse(lastAcceptedUpdatedAt),
      lastDispatchedUpdatedAt === null ? -Infinity : Date.parse(lastDispatchedUpdatedAt),
    );
    const needsAttention = attentionAtMs > seenAtMs;
    if (
      retryPending ||
      hasUnseenCompletion ||
      needsAttention ||
      elapsed >= VISIT_DISPATCH_THROTTLE_MS
    ) {
      dispatch(shell, visitedAt, false);
      return;
    }
    cancelTimer = hooks.schedule(VISIT_DISPATCH_THROTTLE_MS - elapsed, () =>
      dispatch(shell, visitedAt, false),
    );
  };

  return {
    update: () => onShell(hooks.shell()),
    stop: () => {
      active = false;
      clearTimer();
      if (openClaimed) hooks.threadOpens.release(ref.environmentId, ref.threadId);
    },
  };
}

// oxlint-disable-next-line effecttsgo/global-date -- Atom subscriptions run outside an Effect runtime
const now = () => Date.now();
const schedule: ThreadVisitTrackerHooks["schedule"] = (delayMs, run) => {
  // oxlint-disable-next-line effecttsgo/global-timers -- Atom subscriptions run outside an Effect runtime
  const timer = setTimeout(run, delayMs);
  return () => clearTimeout(timer);
};

function latestRequestAt(shell: EnvironmentThreadShell) {
  const request = shell.hasPendingApprovals && shell.source.pendingRuntimeRequest;
  const approvalAt = request ? DateTime.formatIso(request.createdAt) : null;
  const inputAt = shell.pendingUserInputAt;
  return approvalAt && (!inputAt || approvalAt > inputAt) ? approvalAt : inputAt;
}

export function createThreadVisitShellAtom(
  shells: Pick<
    ReturnType<typeof createEnvironmentThreadShellAtoms>,
    "threadShellAtom" | "childThreadInputsAtom"
  >,
) {
  const family = Atom.family((key: string) => {
    const ref = parseThreadKey(key);
    return Atom.make((get) => {
      const shell = get(shells.threadShellAtom(ref));
      if (!shell) return null;
      const nowMs = now();
      const wokeAt = threadWokeAt(shell, { now: DateTime.formatIso(DateTime.makeUnsafe(nowMs)) });
      const wakeAtMs = shell.snoozedUntil == null ? NaN : Date.parse(shell.snoozedUntil);
      if (wokeAt === null && wakeAtMs > nowMs) {
        get.addFinalizer(
          schedule(Math.min(wakeAtMs - nowMs + 50, 2_147_483_647), () => get.refreshSelf()),
        );
      }
      let requestAt = latestRequestAt(shell);
      let updatedAt = shell.updatedAt;
      if (shell.pendingSubagentRequest != null) {
        for (const child of get(shells.childThreadInputsAtom(ref))) {
          if (child.environmentId !== ref.environmentId) continue;
          const current = get(
            shells.threadShellAtom({ environmentId: ref.environmentId, threadId: child.id }),
          );
          if (!current) continue;
          // Cover the child's alert timestamp, but only a new request bypasses the throttle.
          if (current.updatedAt > updatedAt) updatedAt = current.updatedAt;
          const childRequestAt = latestRequestAt(current);
          if (childRequestAt && (!requestAt || childRequestAt > requestAt))
            requestAt = childRequestAt;
        }
      }
      return { ...shell, updatedAt, wokeAt, requestAt };
    }).pipe(Atom.withLabel(`thread-visit-shell:${key}`));
  });
  return (ref: ScopedThreadRef) => family(threadKey(ref));
}

/**
 * While mounted and `viewingAtom` holds, a tracker counts as the user viewing the thread: the first
 * view records one open (which also feeds search ranking), and every shell update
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
        threadOpens: options.threadOpens,
        now,
        schedule,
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
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const threadOpens = yield* ThreadOpens;
  const viewing = yield* Effect.serviceOption(ThreadViewing);
  // Visits already sent belong to the service, not the thread: leaving it does not cancel one.
  const runSent = yield* FiberSet.makeRuntime<SecureRandom.SecureRandom>();
  return ThreadVisits.of({
    track: Effect.fn("ThreadVisits.track")(function* (ref) {
      const clock = yield* Clock.Clock;
      // Timers and visits waiting for the socket end with the tracking.
      const runTracked = yield* FiberSet.makeRuntime();
      const latest = {
        shell: null as VisitedShell | null,
        generation: 0,
        viewing: Option.isNone(viewing),
      };
      const tracker = startThreadVisitTracker({
        ref,
        threadOpens,
        shell: () => latest.shell,
        sessionGeneration: () => latest.generation,
        viewing: () => latest.viewing,
        now: () => clock.currentTimeMillisUnsafe(),
        schedule: (delayMs, run) => {
          const timer = runTracked(
            Effect.sleep(Duration.millis(delayMs)).pipe(Effect.andThen(Effect.sync(run))),
          );
          return () => {
            timer.interruptUnsafe();
          };
        },
        // A cached shell can arrive before the socket does. Sending then would fail and park the
        // open until the throttle passes, so the visit waits for the environment's session.
        send: (target, done, onInvoked, onCancelled) => {
          runTracked(
            sessions.transportSession(target.environmentId).pipe(
              Stream.filter(Option.isSome),
              Stream.runHead,
              Effect.andThen(
                sessions
                  .sessionGeneration(target.environmentId)
                  .pipe(Stream.runHead, Effect.map(Option.getOrElse(() => latest.generation))),
              ),
              Effect.andThen((generation) =>
                Effect.sync(() => {
                  if (!latest.viewing) {
                    onCancelled?.();
                    return;
                  }
                  latest.generation = Math.max(latest.generation, generation);
                  onInvoked?.(latest.generation);
                  runSent(
                    registry.run(target.environmentId, visitThread(target.input)).pipe(
                      Effect.exit,
                      Effect.map((exit) => done(Exit.isSuccess(exit))),
                    ),
                  );
                }),
              ),
            ),
          );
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
    }, Effect.scoped),
  });
});

export const layer = Layer.effect(ThreadVisits, make);
