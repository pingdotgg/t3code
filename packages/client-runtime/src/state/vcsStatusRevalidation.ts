// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- The wake debounce and cooldown run outside an Effect runtime.
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { type AtomCommand, type AtomCommandResult, runAtomCommand } from "./runtime.ts";

export interface VcsStatusRevalidationTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
}

interface CoordinatorTarget {
  readonly target: VcsStatusRevalidationTarget;
}

interface CoordinatorState {
  readonly activeTargets: Map<string, CoordinatorTarget>;
  /** Counts overlapping refreshes per checkout; a forced reconnect can overlap a wake refresh. */
  readonly inFlight: Map<string, number>;
  readonly lastRefreshedAt: Map<string, number>;
  /** Wake targets queued for this registry's shared worker pool. */
  readonly pendingWakeKeys: Set<string>;
  activeWakeWorkers: number;
  unsubscribeWake: (() => void) | undefined;
  wakeTimer: ReturnType<typeof setTimeout> | undefined;
}

const keyOf = (target: VcsStatusRevalidationTarget) =>
  JSON.stringify([target.environmentId, target.cwd]);

/** One atom per checkout. All checkouts in a registry share one wake listener,
 * debounce timer, in-flight dedupe set, and optional cooldown, so many sidebar
 * rows cannot flood the server with refresh RPCs. */
export function createVcsStatusRevalidationAtomFamily<
  R,
  TInput extends { readonly cwd: string } = { readonly cwd: string },
>(input: {
  readonly refreshStatus: AtomCommand<
    { readonly environmentId: EnvironmentId; readonly input: TInput },
    R,
    unknown
  >;
  readonly makeInput?: (cwd: string) => TInput;
  readonly connected?: (environmentId: EnvironmentId) => Atom.Atom<boolean>;
  /** Defaults to true when `connected` is provided; set false to only gate wake refreshes. */
  readonly refreshOnConnect?: boolean;
  readonly subscribeWake?: (wake: () => void) => () => void;
  readonly wakeDebounceMs?: number;
  readonly wakeCooldownMs?: number;
  readonly wakeMaxConcurrency?: number;
  readonly onRefreshed?: (result: AtomCommandResult<R, unknown>) => void;
}) {
  const wakeDebounceMs = input.wakeDebounceMs ?? 0;
  const wakeCooldownMs = input.wakeCooldownMs ?? 0;
  const wakeMaxConcurrency = input.wakeMaxConcurrency ?? Number.POSITIVE_INFINITY;
  const refreshOnConnect = input.refreshOnConnect ?? true;

  const isTargetConnected = (
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ): boolean =>
    input.connected === undefined ? true : registry.get(input.connected(environmentId));

  const coordinators = new WeakMap<AtomRegistry.AtomRegistry, CoordinatorState>();

  const coordinatorFor = (registry: AtomRegistry.AtomRegistry): CoordinatorState => {
    let state = coordinators.get(registry);
    if (state === undefined) {
      state = {
        activeTargets: new Map(),
        inFlight: new Map(),
        lastRefreshedAt: new Map(),
        pendingWakeKeys: new Set(),
        activeWakeWorkers: 0,
        unsubscribeWake: undefined,
        wakeTimer: undefined,
      };
      coordinators.set(registry, state);
    }
    return state;
  };

  const refreshTarget = async (
    state: CoordinatorState,
    registry: AtomRegistry.AtomRegistry,
    key: string,
    options: { readonly force?: boolean } = {},
  ): Promise<void> => {
    const inFlight = state.inFlight.get(key) ?? 0;
    if (inFlight > 0 && options.force !== true) return;
    const entry = state.activeTargets.get(key);
    if (entry === undefined) return;
    // A forced reconnect bypasses the cooldown and may run alongside an in-flight wake
    // refresh. Counting runs per checkout keeps the in-flight state until the last one
    // settles, so no overlap clears another's dedupe slot.
    state.inFlight.set(key, inFlight + 1);
    state.lastRefreshedAt.set(key, Date.now());
    try {
      const { environmentId, cwd } = entry.target;
      const refreshInput = (input.makeInput?.(cwd) ?? { cwd }) as TInput;
      const result = await runAtomCommand(
        registry,
        input.refreshStatus,
        { environmentId, input: refreshInput },
        { reportFailure: false },
      );
      input.onRefreshed?.(result);
    } finally {
      const remaining = (state.inFlight.get(key) ?? 1) - 1;
      if (remaining <= 0) state.inFlight.delete(key);
      else state.inFlight.set(key, remaining);
      state.lastRefreshedAt.set(key, Date.now());
    }
  };

  const wakeWorker = async (
    state: CoordinatorState,
    registry: AtomRegistry.AtomRegistry,
  ): Promise<void> => {
    try {
      for (;;) {
        const next = state.pendingWakeKeys.values().next();
        if (next.done === true) return;
        const key = next.value;
        state.pendingWakeKeys.delete(key);
        // The target may have unmounted, disconnected, been refreshed by a reconnect,
        // or been refreshed by an earlier worker while it waited in the shared queue.
        const entry = state.activeTargets.get(key);
        if (entry === undefined || state.inFlight.has(key)) continue;
        if (!isTargetConnected(registry, entry.target.environmentId)) continue;
        const last = state.lastRefreshedAt.get(key);
        if (wakeCooldownMs > 0 && last !== undefined && Date.now() - last < wakeCooldownMs)
          continue;
        await refreshTarget(state, registry, key).catch(() => undefined);
      }
    } finally {
      state.activeWakeWorkers -= 1;
    }
  };

  const runWakeRefreshes = (state: CoordinatorState, registry: AtomRegistry.AtomRegistry): void => {
    const now = Date.now();
    // Drop stale cooldown records for checkouts that are no longer mounted.
    for (const [key, at] of state.lastRefreshedAt) {
      if (!state.activeTargets.has(key) && now - at >= wakeCooldownMs) {
        state.lastRefreshedAt.delete(key);
      }
    }
    // The queue is shared across wake rounds, so a second wake while workers are busy
    // only tops up the pool instead of starting a parallel one.
    for (const [key, entry] of state.activeTargets) {
      if (state.inFlight.has(key) || state.pendingWakeKeys.has(key)) continue;
      if (!isTargetConnected(registry, entry.target.environmentId)) continue;
      const last = state.lastRefreshedAt.get(key);
      if (wakeCooldownMs > 0 && last !== undefined && now - last < wakeCooldownMs) continue;
      state.pendingWakeKeys.add(key);
    }
    const cap = Number.isFinite(wakeMaxConcurrency)
      ? Math.max(1, Math.floor(wakeMaxConcurrency))
      : Number.POSITIVE_INFINITY;
    const desired = Math.min(cap, state.pendingWakeKeys.size);
    while (state.activeWakeWorkers < desired) {
      state.activeWakeWorkers += 1;
      void wakeWorker(state, registry);
    }
  };

  const ensureWakeSubscription = (
    state: CoordinatorState,
    registry: AtomRegistry.AtomRegistry,
  ): void => {
    const subscribeWake = input.subscribeWake;
    if (subscribeWake === undefined || state.unsubscribeWake !== undefined) return;
    state.unsubscribeWake = subscribeWake(() => {
      if (state.wakeTimer !== undefined) clearTimeout(state.wakeTimer);
      state.wakeTimer = setTimeout(() => {
        state.wakeTimer = undefined;
        runWakeRefreshes(state, registry);
      }, wakeDebounceMs);
    });
  };

  const teardownWake = (state: CoordinatorState): void => {
    if (state.wakeTimer !== undefined) {
      clearTimeout(state.wakeTimer);
      state.wakeTimer = undefined;
    }
    state.pendingWakeKeys.clear();
    const unsubscribe = state.unsubscribeWake;
    state.unsubscribeWake = undefined;
    unsubscribe?.();
  };

  const family = Atom.family((key: string) => {
    const [environmentId, cwd] = JSON.parse(key) as [EnvironmentId, string];
    const target: VcsStatusRevalidationTarget = { environmentId, cwd };

    const registrationAtom = Atom.make((get) => {
      const state = coordinatorFor(get.registry);
      state.activeTargets.set(key, { target });
      if (input.connected !== undefined && !refreshOnConnect) {
        get.mount(input.connected(environmentId));
      }
      ensureWakeSubscription(state, get.registry);
      get.addFinalizer(() => {
        state.activeTargets.delete(key);
        state.pendingWakeKeys.delete(key);
        if (state.activeTargets.size === 0) {
          teardownWake(state);
        }
      });
    }).pipe(Atom.withLabel(`vcs-status-revalidation:registration:${key}`));

    return Atom.make((get) => {
      get(registrationAtom);
      const connected = input.connected;
      // Rebuilds only when the connection flag flips, so each reconnect refreshes once.
      // A reconnect bypasses the wake cooldown and may run alongside an in-flight wake
      // refresh; it is never deduped against one.
      if (connected !== undefined && refreshOnConnect && get(connected(environmentId))) {
        void refreshTarget(coordinatorFor(get.registry), get.registry, key, {
          force: true,
        }).catch(() => undefined);
      }
    }).pipe(Atom.withLabel(`vcs-status-revalidation:${key}`));
  });

  const idle = Atom.make<void>(undefined).pipe(Atom.withLabel("vcs-status-revalidation:idle"));
  return (rawTarget: VcsStatusRevalidationTarget | null): Atom.Atom<void> => {
    if (rawTarget === null) return idle;
    return family(keyOf(rawTarget));
  };
}
