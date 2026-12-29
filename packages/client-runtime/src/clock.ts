// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- Render clocks for React hooks, outside an Effect runtime.

import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

/**
 * A `useSyncExternalStore`-shaped clock. Snapshots stay cached between
 * notifications while subscribed, as `useSyncExternalStore` requires.
 */
export interface ClockStore<A> {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => A;
}

// setTimeout fires immediately for delays beyond a signed 32-bit int.
const MAX_TIMEOUT_MS = 2_147_483_647;

function makeTickStore<A>(read: () => A, periodMs: number): ClockStore<A> {
  let value = read();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<() => void>();

  // Each tick lands on a wall-clock boundary so every subscriber updates in
  // the same frame instead of each drifting on its own phase.
  const schedule = () => {
    timer = setTimeout(
      () => {
        timer = undefined;
        const next = read();
        if (next !== value) {
          value = next;
          for (const listener of listeners) listener();
        }
        // Listeners may unsubscribe (stopping the clock) or resubscribe (arming
        // a fresh timer) while notified; only continue a clock nobody re-armed.
        if (listeners.size > 0 && timer === undefined) schedule();
      },
      periodMs - (Date.now() % periodMs),
    );
  };

  return {
    subscribe: (listener) => {
      if (listeners.size === 0) {
        value = read();
        schedule();
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          clearTimeout(timer);
          timer = undefined;
        }
      };
    },
    getSnapshot: () => {
      if (timer === undefined) value = read();
      return value;
    },
  };
}

/** Shared by running timers that display tenths of a second. */
const tenthSecondTick = makeTickStore(() => Math.floor(Date.now() / 100) * 100, 100);

/** Epoch ms floored to the second, advancing on each wall-clock second. */
export const secondTick: ClockStore<number> = makeTickStore(
  () => Math.floor(Date.now() / 1000) * 1000,
  1000,
);

/**
 * The environment's clock, for a duration whose start its host stamped. Live
 * durations show tenths for the first ten seconds, then share the second tick.
 */
export function durationClock(
  environmentId: EnvironmentId,
  startedAtMs: number,
): ClockStore<number> {
  const readSecond = () => toServerClock(environmentId, secondTick.getSnapshot());
  if (!Number.isFinite(startedAtMs)) {
    return { subscribe: secondTick.subscribe, getSnapshot: readSecond };
  }
  const switchAt = startedAtMs + 10_000;
  const getSnapshot = () => {
    const second = readSecond();
    // Between the cutoff and the next whole second, never step back into tenths.
    return second >= switchAt
      ? second
      : Math.min(toServerClock(environmentId, tenthSecondTick.getSnapshot()), switchAt);
  };
  return {
    getSnapshot,
    subscribe(listener) {
      if (getSnapshot() >= switchAt) return secondTick.subscribe(listener);
      let unsubscribe = tenthSecondTick.subscribe(() => {
        if (getSnapshot() >= switchAt) {
          unsubscribe();
          unsubscribe = secondTick.subscribe(listener);
        }
        listener();
      });
      return () => unsubscribe();
    },
  };
}

/** ISO timestamp truncated to the minute (`YYYY-MM-DDTHH:mm`). */
export const minuteTick: ClockStore<string> = makeTickStore(
  () => new Date().toISOString().slice(0, 16),
  60_000,
);

// How far each environment's clock runs ahead of this one. Timers read it on
// every tick, so a reconnect's new reading lands without a re-render.
const serverClockOffsets = new Map<EnvironmentId, number>();
interface Link {
  readonly environmentId: EnvironmentId;
  readonly millis: number;
  open: boolean;
}
const links = new Set<Link>();

/** Measured once per connection. The returned function says that the connection has ended. */
export const recordRoundTrip = (environmentId: EnvironmentId, millis: number) => {
  const link: Link = { environmentId, millis, open: true };
  links.add(link);
  // The last connection to an environment stays until the next one opens.
  const forgetEnded = () => {
    const known = [...links].filter((other) => other.environmentId === environmentId);
    if (!known.some((other) => other.open)) return;
    for (const other of known) if (!other.open) links.delete(other);
  };
  forgetEnded();
  return () => {
    link.open = false;
    forgetEnded();
  };
};

/**
 * Whether the best open connection is slow, to one environment or to any. While none is open, the
 * last ones decide: a client that is reconnecting over a slow link still has a slow link.
 */
export const linkLooksSlow = (environmentId?: EnvironmentId) => {
  const known = [...links].filter(
    (link) => environmentId === undefined || link.environmentId === environmentId,
  );
  const open = known.filter((link) => link.open);
  return known.length > 0 && (open.length > 0 ? open : known).every(({ millis }) => millis >= 400);
};

/**
 * The host stamped `serverTimeMs` between the request and its reply, so the
 * offset lies within that window. Keep the one nearest 0, so clocks that agree
 * read as 0 instead of shifting every timer by network latency.
 */
export function recordServerClock(
  environmentId: EnvironmentId,
  sample: {
    readonly serverTimeMs: number | undefined;
    readonly requestedAtMs: number;
    readonly receivedAtMs: number;
  },
): void {
  const { serverTimeMs, requestedAtMs, receivedAtMs } = sample;
  if (serverTimeMs === undefined || !Number.isFinite(serverTimeMs)) {
    serverClockOffsets.delete(environmentId);
    return;
  }
  serverClockOffsets.set(
    environmentId,
    serverTimeMs > receivedAtMs
      ? serverTimeMs - receivedAtMs
      : serverTimeMs < requestedAtMs
        ? serverTimeMs - requestedAtMs
        : 0,
  );
}

/**
 * A timestamp stamped by the host is never in its own future, so it gives a
 * lower bound on the host's clock. Raises a stale negative offset (for example
 * when a VM or WSL clock catches up after host sleep) without shifting a clock
 * that already agrees.
 */
export function observeServerTime(
  environmentId: EnvironmentId,
  serverTimeMs: number,
  receivedAtMs: number,
): void {
  const currentOffset = serverClockOffsets.get(environmentId);
  if (
    currentOffset === undefined ||
    !Number.isFinite(serverTimeMs) ||
    !Number.isFinite(receivedAtMs)
  ) {
    return;
  }
  if (receivedAtMs + currentOffset >= serverTimeMs) return;
  serverClockOffsets.set(environmentId, serverTimeMs - receivedAtMs);
}

/** Converts client epoch milliseconds to the environment's clock. */
export function toServerClock(environmentId: EnvironmentId, clientMs: number): number {
  return clientMs + (serverClockOffsets.get(environmentId) ?? 0);
}

export interface DeadlineStore extends ClockStore<boolean> {
  /**
   * Re-checks `Date.now()` and notifies if the deadline has passed. For callers
   * that observe the deadline first, e.g. a click after a throttled or slept
   * timer, so the snapshot catches up without waiting for the late timer.
   */
  readonly refresh: () => void;
}

const neverPassed: DeadlineStore = {
  subscribe: () => () => {},
  getSnapshot: () => false,
  refresh: () => {},
};

const alreadyPassed: DeadlineStore = {
  subscribe: () => () => {},
  getSnapshot: () => true,
  refresh: () => {},
};

interface DeadlineEntry {
  readonly store: DeadlineStore;
  readonly listeners: Set<() => void>;
  passed: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
}

// The single owner of each subscribed deadline. Handles obtained before the
// entry exists join it on subscribe, so they share its timer and notifications.
const deadlines = new Map<number, DeadlineEntry>();

function passDeadline(entry: DeadlineEntry) {
  clearTimeout(entry.timer);
  entry.timer = undefined;
  entry.passed = true;
  for (const listener of entry.listeners) listener();
}

function armDeadline(entry: DeadlineEntry, deadlineMs: number) {
  const delay = deadlineMs - Date.now();
  if (delay <= 0) {
    passDeadline(entry);
    return;
  }
  entry.timer = setTimeout(() => armDeadline(entry, deadlineMs), Math.min(delay, MAX_TIMEOUT_MS));
}

/** The epoch-ms deadline `delayMs` from now, for `deadlineStore`. */
export function deadlineAfter(delayMs: number): number {
  return Date.now() + delayMs;
}

/**
 * Whether `Date.now()` has reached `deadlineMs`. One timer per distinct
 * deadline, shared by its subscribers; once passed the snapshot stays true.
 * Deadlines register only while subscribed, so renders React discards leak nothing.
 * A non-finite deadline never passes.
 */
export function deadlineStore(deadlineMs: number | null): DeadlineStore {
  if (deadlineMs === null || !Number.isFinite(deadlineMs)) return neverPassed;
  if (deadlineMs <= Date.now()) return alreadyPassed;
  const existing = deadlines.get(deadlineMs);
  if (existing !== undefined) return existing.store;

  const store: DeadlineStore = {
    subscribe: (listener) => {
      let entry = deadlines.get(deadlineMs);
      if (entry === undefined) {
        entry = { store, listeners: new Set(), passed: Date.now() >= deadlineMs, timer: undefined };
        deadlines.set(deadlineMs, entry);
        if (!entry.passed) armDeadline(entry, deadlineMs);
      }
      const joined = entry;
      joined.listeners.add(listener);
      return () => {
        joined.listeners.delete(listener);
        if (joined.listeners.size > 0) return;
        clearTimeout(joined.timer);
        joined.timer = undefined;
        if (deadlines.get(deadlineMs) === joined) deadlines.delete(deadlineMs);
      };
    },
    getSnapshot: () => deadlines.get(deadlineMs)?.passed ?? Date.now() >= deadlineMs,
    refresh: () => {
      const entry = deadlines.get(deadlineMs);
      if (entry !== undefined && !entry.passed && Date.now() >= deadlineMs) passDeadline(entry);
    },
  };
  return store;
}
