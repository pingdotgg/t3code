// oxlint-disable effecttsgo/global-timers -- The group's timer runs in web and native clients, outside an Effect runtime.
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

/** The time between two groups while values keep changing. */
const MIN_GROUP_MS = 150;
/** The longest a value waits for the group it shares. */
export const MAX_GROUP_MS = 300;
/** Once no value changed for this long, the group has everyone it can get and publishes. */
const QUIET_MS = 30;
/**
 * The longest values wait for a launch. A phone's launch screen stays up this long for what it
 * shows first, so nobody sees the wait.
 */
const MAX_LAUNCH_MS = 1_500;

export interface GroupUpdatesOptions<A> {
  /**
   * Whether a value is what the user waits for, such as an environment that is up to date. A change
   * to it waits only for others like it, and not for values that keep changing meanwhile.
   */
  readonly upToDate?: (value: A) => boolean;
  /**
   * True while this value is about to come up to date. While that is true of none, one that did
   * does not wait for others.
   */
  readonly behind?: Atom.Atom<boolean>;
}

const groupingRegistries = new WeakSet<AtomRegistry.AtomRegistry>();

/**
 * Turns `groupUpdates` on for a client. The phone clients use it: their one JS thread also draws
 * the lists. Elsewhere every change reaches readers at once.
 */
export const groupUpdatesIn = (registry: AtomRegistry.AtomRegistry): void => {
  groupingRegistries.add(registry);
};

const waiting = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | undefined;
let nextGroupAt = 0;
let firstChangeAt = 0;
let lastChangeAt = 0;
/** When the last value came up to date, if that waits. */
let lastUpToDateAt = Infinity;
/** Followed values that are about to come up to date. */
const behind = new Set<() => void>();
/** The timer that waits for a group, as opposed to the one that times a redraw. */
let waitsForGroup = false;
/** The launch has not drawn its first frame. */
let launching = false;
let timersPaused = false;

const publishGroup = () => {
  const startedAt = performance.now();
  const group = [...waiting];
  waiting.clear();
  // First, so that a reader that throws below cannot leave it set: no later group would start.
  timer = undefined;
  lastUpToDateAt = Infinity;
  Atom.batch(() => {
    for (const publish of group) publish();
  });
  if (timersPaused) return;
  // Readers redraw before the next timer runs. On a busy phone a redraw can take most of the
  // shortest window, so the window grows with it and leaves time for the connections themselves.
  timer = setTimeout(() => {
    timer = undefined;
    const now = performance.now();
    nextGroupAt = now + Math.min(MAX_GROUP_MS, Math.max(MIN_GROUP_MS, 3 * (now - startedAt)));
    if (waiting.size > 0) scheduleGroup();
  }, 0);
};

const groupDueAt = () =>
  launching
    ? firstChangeAt + MAX_LAUNCH_MS
    : Math.min(
        nextGroupAt,
        lastChangeAt + QUIET_MS,
        lastUpToDateAt + (behind.size === 0 ? 0 : QUIET_MS),
      );

const scheduleGroup = () => {
  waitsForGroup = true;
  timer = setTimeout(
    () => {
      waitsForGroup = false;
      if (performance.now() >= groupDueAt()) publishGroup();
      else scheduleGroup();
    },
    Math.max(0, groupDueAt() - performance.now()),
  );
};

/** Ends the wait for others to come up to date once none is about to. */
const stopWaitingForNone = () => {
  if (behind.size > 0 || lastUpToDateAt === Infinity || !waitsForGroup || waiting.size === 0)
    return;
  clearTimeout(timer);
  scheduleGroup();
};

/** For an action that decides from these values: what waits for a group publishes now. */
export const publishWaitingUpdates = (): void => {
  clearTimeout(timer);
  timer = undefined;
  waitsForGroup = false;
  if (waiting.size > 0) publishGroup();
};

/**
 * Gives a launch's first frame everything it shows in one update, as soon as `firstFrameReadAtom` is
 * true, and nothing later: a redraw for each environment that connects would come before that
 * frame. Call the result once that frame is on its way to the screen.
 */
export const holdUpdateGroupsForLaunch = (
  registry: AtomRegistry.AtomRegistry,
  firstFrameReadAtom: Atom.Atom<boolean>,
): (() => void) => {
  launching = true;
  const stop = registry.subscribe(firstFrameReadAtom, (read) => {
    // A source tells the atoms that read it before it tells its group. No timer either: App can
    // hold the thread from here to the first frame.
    if (read) queueMicrotask(publishWaitingUpdates);
  });
  return () => {
    stop();
    launching = false;
    publishWaitingUpdates();
  };
};

/**
 * For a host that stops timers, such as an Android app in the background: no group would ever
 * publish there, and queued messages wait for these values. While paused, changes publish at once.
 */
export const pauseUpdateGroups = (paused: boolean): void => {
  timersPaused = paused;
  if (paused) publishWaitingUpdates();
};

/**
 * Follows a value each environment has its own copy of. Environments connect at the same time, and
 * lists read all of them, so publishing every change on its own redraws those lists several times
 * per environment. Changes close together reach readers in one update with their latest values.
 * Only for values that are shown: a permission check or a credential must read the source.
 */
export const groupUpdates = <A>(
  source: Atom.Atom<A>,
  { upToDate, behind: behindAtom }: GroupUpdatesOptions<A> = {},
): Atom.Atom<A> =>
  Atom.readable(
    (get) => {
      if (!groupingRegistries.has(get.registry)) return get(source);
      let latest = get.once(source);
      const publish = () => get.setSelf(get.once(source));
      get.addFinalizer(() => {
        waiting.delete(publish);
        if (behind.delete(publish)) stopWaitingForNone();
      });
      if (behindAtom !== undefined) {
        const setBehind = (isBehind: boolean) => {
          if (isBehind) behind.add(publish);
          else if (behind.delete(publish)) stopWaitingForNone();
        };
        setBehind(get.once(behindAtom));
        get.subscribe(behindAtom, setBehind);
      }
      get.subscribe(source, (value) => {
        const cameUpToDate = upToDate?.(latest) === false && upToDate(value);
        latest = value;
        lastChangeAt = performance.now();
        if (waiting.size === 0) firstChangeAt = lastChangeAt;
        waiting.add(publish);
        if (cameUpToDate) {
          lastUpToDateAt = lastChangeAt;
          stopWaitingForNone();
        }
        if (timersPaused) publishGroup();
        else if (timer === undefined) scheduleGroup();
      });
      return latest;
    },
    (refresh) => refresh(source),
  );
