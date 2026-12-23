// oxlint-disable effecttsgo/global-date -- the hold re-reads the list's sections at the wall clock, like the list.
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";

import { deadlineStore, minuteTick } from "../clock.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { getThreadListV2OrderedSection, nextSnoozeWakeAfter } from "./threadList.ts";
import { reconcilePendingThreadOrder, type PendingThreadOrder } from "./threadOrder.ts";

export interface PendingThreadOrderHold {
  /** Rechecks the hold; false once the rows no longer match it. */
  readonly isPending: () => boolean;
  /** Marks the moves sent; the hold ends when the server's keys confirm them. */
  readonly complete: () => void;
  readonly cancel: () => void;
}

/**
 * Keeps a moved row in its new place while the move's commands run, until the server's order
 * keys confirm it or a shell change makes the hold stale. Only one hold is live at a time.
 */
export function createPendingThreadOrderHold(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly threadsAtom: Atom.Atom<ReadonlyArray<EnvironmentThreadShell>>;
  /** The environments whose server config is loaded, keyed by id. */
  readonly serverConfigsAtom: Atom.Atom<ReadonlyMap<EnvironmentId, unknown>>;
  readonly queuedThreadKeysAtom?: Atom.Atom<ReadonlySet<string>>;
  readonly label: string;
}) {
  const { registry } = input;
  const pendingThreadOrderAtom = Atom.make<PendingThreadOrder | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(input.label),
  );

  let refreshPendingOrder: (() => void) | undefined;
  // Starting another hold tears down the previous one's subscriptions so its clocks and listeners
  // do not outlive it.
  let teardownPendingOrder: (() => void) | undefined;

  function getPendingThreadOrder(): PendingThreadOrder | null {
    refreshPendingOrder?.();
    return registry.get(pendingThreadOrderAtom);
  }

  function beginPendingThreadOrder(pending: PendingThreadOrder): PendingThreadOrderHold {
    const unsubscribers: (() => void)[] = [];
    // A timed wake can change section membership without a shell event, so the hold also
    // re-checks on each minute and at the next snooze expiry.
    let wake: { readonly atMs: number | null; readonly unsubscribe: () => void } | null = null;
    const armWake = (atMs: number | null) => {
      if (wake?.atMs === atMs) return;
      wake?.unsubscribe();
      wake = { atMs, unsubscribe: deadlineStore(atMs).subscribe(refresh) };
    };
    const teardown = () => {
      for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
      wake?.unsubscribe();
      wake = null;
    };
    const cancel = () => {
      if (refreshPendingOrder !== refresh) return;
      refreshPendingOrder = undefined;
      teardownPendingOrder = undefined;
      teardown();
      registry.set(pendingThreadOrderAtom, null);
    };
    const refresh = () => {
      if (refreshPendingOrder !== refresh) return;
      const current = registry.get(pendingThreadOrderAtom);
      if (current === null) return;
      const loaded = new Set(registry.get(input.serverConfigsAtom).keys());
      const threads = registry.get(input.threadsAtom);
      const nowMs = Date.now();
      const ordered = getThreadListV2OrderedSection({
        threads,
        section: current.section,
        now: new Date(nowMs).toISOString(),
        ...(input.queuedThreadKeysAtom
          ? { queuedThreadKeys: registry.get(input.queuedThreadKeysAtom) }
          : {}),
        settlementEnvironmentIds: loaded,
        snoozeEnvironmentIds: loaded,
      });
      const next = reconcilePendingThreadOrder(current, ordered);
      if (next === null) {
        cancel();
        return;
      }
      if (next !== current) registry.set(pendingThreadOrderAtom, next);
      armWake(nextSnoozeWakeAfter(threads, nowMs));
    };
    teardownPendingOrder?.();
    refreshPendingOrder = refresh;
    teardownPendingOrder = teardown;
    registry.set(pendingThreadOrderAtom, pending);
    unsubscribers.push(
      registry.subscribe(input.threadsAtom, refresh),
      registry.subscribe(input.serverConfigsAtom, refresh),
      ...(input.queuedThreadKeysAtom
        ? [registry.subscribe(input.queuedThreadKeysAtom, refresh)]
        : []),
      minuteTick.subscribe(refresh),
    );
    armWake(nextSnoozeWakeAfter(registry.get(input.threadsAtom), Date.now()));
    return {
      isPending: () => {
        refresh();
        return refreshPendingOrder === refresh;
      },
      complete: () => {
        if (refreshPendingOrder !== refresh) return;
        const current = registry.get(pendingThreadOrderAtom);
        if (current !== null) {
          registry.set(pendingThreadOrderAtom, { ...current, commandsComplete: true });
          refresh();
        }
      },
      cancel,
    };
  }

  return { pendingThreadOrderAtom, getPendingThreadOrder, beginPendingThreadOrder };
}
