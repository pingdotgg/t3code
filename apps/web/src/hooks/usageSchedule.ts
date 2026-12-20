import type { EnvironmentId } from "@t3tools/contracts";

export type RefreshTargets = ReadonlyMap<EnvironmentId, ReadonlyMap<string, number>>;

// The coordinator owns the cooldown. A manual check can move eligibility past our wake-up.
const interval = 5 * 60_000;
const retry = 60_000;

export function scheduleUsageRefresh(
  read: () => RefreshTargets,
  refresh: (id: EnvironmentId) => Promise<boolean>,
) {
  const due = new Map<EnvironmentId, number>();
  const handled = new Set<string>();
  const pending = new Set<EnvironmentId>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  function update() {
    clearTimeout(timer);
    if (disposed || document.hidden) return;
    const now = Date.now();
    const targets = read();
    let next = Infinity;
    const current = new Set<string>();
    for (const id of due.keys()) if (!targets.has(id)) due.delete(id);
    for (const [id, resets] of targets) {
      let at = due.get(id) ?? now;
      for (const [key, reset] of resets) {
        current.add(key);
        if (!handled.has(key)) {
          at = Math.min(at, reset);
          if (reset <= now) handled.add(key);
        }
      }
      if (pending.has(id)) continue;
      if (at > now) {
        next = Math.min(next, at);
        continue;
      }
      pending.add(id);
      void refresh(id).then(
        (ran) => finish(id, ran ? interval : retry),
        () => finish(id, interval),
      );
    }
    for (const key of handled) if (!current.has(key)) handled.delete(key);
    if (Number.isFinite(next)) timer = setTimeout(update, Math.max(0, next - Date.now()));
  }

  function finish(id: EnvironmentId, delay: number) {
    pending.delete(id);
    due.set(id, Date.now() + delay);
    update();
  }

  document.addEventListener("visibilitychange", update);
  window.addEventListener("focus", update);
  update();
  return {
    update,
    dispose() {
      disposed = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("focus", update);
    },
  };
}
