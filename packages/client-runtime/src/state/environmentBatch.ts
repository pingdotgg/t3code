// oxlint-disable effecttsgo/global-timers -- Atom registry coalescing runs outside an Effect runtime across web and native clients.
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom, type AtomRegistry } from "effect/reactivity";

const COALESCE_WINDOW_MS = 100;

type Batcher = ReturnType<typeof createBatcher>;
const batchers = new WeakMap<AtomRegistry.AtomRegistry, Batcher>();

function createBatcher() {
  const mountedCounts = new Map<EnvironmentId, number>();
  const pending = new Set<() => void>();
  let syncingCount = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const flush = () => {
    clearTimer();
    if (pending.size === 0) return;
    const updates = Array.from(pending);
    pending.clear();
    Atom.batch(() => {
      for (const apply of updates) apply();
    });
  };

  return {
    register(environmentId: EnvironmentId, initialSyncing: boolean) {
      mountedCounts.set(environmentId, (mountedCounts.get(environmentId) ?? 0) + 1);
      let isSyncing = initialSyncing;
      if (isSyncing) syncingCount += 1;

      return {
        setSyncing(next: boolean) {
          if (next === isSyncing) return;
          isSyncing = next;
          syncingCount += next ? 1 : -1;
        },
        schedule(apply: () => void) {
          if (mountedCounts.size <= 1 || (syncingCount <= 0 && pending.size === 0)) {
            apply();
            return;
          }
          pending.add(apply);
          if (syncingCount <= 0) {
            flush();
            return;
          }
          timer ??= setTimeout(flush, COALESCE_WINDOW_MS);
        },
        dispose(apply: () => void) {
          pending.delete(apply);
          if (isSyncing) {
            isSyncing = false;
            syncingCount -= 1;
          }
          const remaining = (mountedCounts.get(environmentId) ?? 1) - 1;
          if (remaining <= 0) mountedCounts.delete(environmentId);
          else mountedCounts.set(environmentId, remaining);

          if (pending.size === 0) {
            clearTimer();
          } else if (syncingCount <= 0) {
            clearTimer();
            timer = setTimeout(flush, 0);
          }
        },
      };
    },
  };
}

export function coalesceEnvironmentAtom<A>(
  environmentId: EnvironmentId,
  source: Atom.Atom<A>,
  isSyncing?: (value: A) => boolean,
): Atom.Atom<A> {
  return Atom.make((get) => {
    let batcher = batchers.get(get.registry);
    if (batcher === undefined) {
      batcher = createBatcher();
      batchers.set(get.registry, batcher);
    }
    let current = get.once(source);
    let mounted = true;
    const apply = () => {
      if (mounted) get.setSelf(current);
    };
    const handle = batcher.register(environmentId, isSyncing?.(current) ?? false);
    get.subscribe(source, (next) => {
      if (Object.is(current, next)) return;
      current = next;
      if (isSyncing !== undefined) handle.setSyncing(isSyncing(next));
      handle.schedule(apply);
    });
    get.addFinalizer(() => {
      mounted = false;
      handle.dispose(apply);
    });
    return current;
  });
}
