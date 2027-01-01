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
 * The longest values wait for a launch: for a source that is still loading, or for the first
 * frame. A phone's launch screen stays up this long for the same reasons, so nobody sees the wait.
 */
const MAX_LAUNCH_MS = 1_500;

export interface GroupUpdatesOptions<A> {
  /**
   * False until the source has its first real value. Until every source has one, their values wait
   * for each other, and the last publishes them at once: the launch draws next, and a timer could
   * not run before that.
   */
  readonly loaded?: (value: A) => boolean;
  /**
   * A change the user waits for, such as an environment that is up to date. It waits only for
   * others like it, and not for values that keep changing meanwhile.
   */
  readonly awaited?: (previous: A, next: A) => boolean;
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
/** When the last awaited change came, if one waits. */
let lastAwaitedAt = Infinity;
/** How many sources have no first value yet. */
let loading = 0;
/** The launch has not drawn its first frame. */
let launching = false;
let timersPaused = false;

const publishGroup = () => {
  const startedAt = performance.now();
  const group = [...waiting];
  waiting.clear();
  // First, so that a reader that throws below cannot leave it set: no later group would start.
  timer = undefined;
  lastAwaitedAt = Infinity;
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
  launching || loading > 0
    ? firstChangeAt + MAX_LAUNCH_MS
    : Math.min(nextGroupAt, lastChangeAt + QUIET_MS, lastAwaitedAt + QUIET_MS);

const scheduleGroup = () => {
  timer = setTimeout(
    () => {
      if (performance.now() >= groupDueAt()) publishGroup();
      else scheduleGroup();
    },
    Math.max(0, groupDueAt() - performance.now()),
  );
};

/** For an action that decides from these values: what waits for a group publishes now. */
export const publishWaitingUpdates = (): void => {
  clearTimeout(timer);
  timer = undefined;
  if (waiting.size > 0) publishGroup();
};

/**
 * Keeps later changes out of a launch's first frame, which shows cached values: a redraw for each
 * environment that connects would come before it. Call the result once that frame is drawn.
 */
export const holdUpdateGroupsForLaunch = (): (() => void) => {
  launching = true;
  return () => {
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
  { loaded, awaited }: GroupUpdatesOptions<A> = {},
): Atom.Atom<A> =>
  Atom.readable(
    (get) => {
      if (!groupingRegistries.has(get.registry)) return get(source);
      let latest = get.once(source);
      let isLoading = loaded !== undefined && !loaded(latest);
      if (isLoading) loading += 1;
      const publish = () => get.setSelf(get.once(source));
      get.addFinalizer(() => {
        waiting.delete(publish);
        if (isLoading) loading -= 1;
      });
      get.subscribe(source, (value) => {
        const previous = latest;
        latest = value;
        lastChangeAt = performance.now();
        if (waiting.size === 0) firstChangeAt = lastChangeAt;
        waiting.add(publish);
        if (awaited?.(previous, value)) lastAwaitedAt = lastChangeAt;
        if (isLoading && loaded?.(value)) {
          isLoading = false;
          loading -= 1;
          if (loading === 0) {
            publishWaitingUpdates();
            return;
          }
        }
        if (timersPaused) publishGroup();
        else if (timer === undefined) scheduleGroup();
      });
      return latest;
    },
    (refresh) => refresh(source),
  );
