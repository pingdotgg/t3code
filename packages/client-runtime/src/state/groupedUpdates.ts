// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- The group's timer runs in web and native clients, outside an Effect runtime, and its window is wall-clock time.
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

/** The time between two groups while values keep changing. */
const MIN_GROUP_MS = 150;
/** The longest a value waits for the group it shares. */
export const MAX_GROUP_MS = 300;
/** Once no value changed for this long, the group has everyone it can get and publishes. */
const QUIET_MS = 30;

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
let lastChangeAt = 0;

const publishGroup = () => {
  const startedAt = Date.now();
  const group = [...waiting];
  waiting.clear();
  Atom.batch(() => {
    for (const publish of group) publish();
  });
  // Readers redraw before the next timer runs. On a busy phone a redraw can take most of the
  // shortest window, so the window grows with it and leaves time for the connections themselves.
  timer = setTimeout(() => {
    timer = undefined;
    const now = Date.now();
    nextGroupAt = now + Math.min(MAX_GROUP_MS, Math.max(MIN_GROUP_MS, 3 * (now - startedAt)));
    if (waiting.size > 0) scheduleGroup();
  }, 0);
};

const scheduleGroup = () => {
  const now = Date.now();
  // A clock set back would otherwise hold values for as long as it moved.
  const delay = Math.min(MAX_GROUP_MS, nextGroupAt - now, lastChangeAt + QUIET_MS - now);
  timer = setTimeout(
    () => {
      const at = Date.now();
      if (at >= nextGroupAt || at >= lastChangeAt + QUIET_MS) publishGroup();
      else scheduleGroup();
    },
    Math.max(0, delay),
  );
};

/**
 * Follows a value each environment has its own copy of. Environments connect at the same time, and
 * lists read all of them, so publishing every change on its own redraws those lists several times
 * per environment. Changes close together reach readers in one update with their latest values.
 * Only for values that are shown: a permission check or a credential must read the source.
 */
export const groupUpdates = <A>(source: Atom.Atom<A>): Atom.Atom<A> =>
  Atom.readable(
    (get) => {
      if (!groupingRegistries.has(get.registry)) return get(source);
      const publish = () => get.setSelf(get.once(source));
      get.addFinalizer(() => waiting.delete(publish));
      get.subscribe(source, () => {
        waiting.add(publish);
        lastChangeAt = Date.now();
        if (timer === undefined) scheduleGroup();
      });
      return get.once(source);
    },
    (refresh) => refresh(source),
  );
