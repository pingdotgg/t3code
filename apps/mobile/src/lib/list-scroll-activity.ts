import * as Effect from "effect/Effect";

const DEFAULT_SCROLL_OWNER = {};
const activeScrollers = new Set<object>();
const idleWaiters = new Set<() => void>();

export function isListScrolling(): boolean {
  return activeScrollers.size > 0;
}

export function setListScrolling(scrolling: boolean, owner: object = DEFAULT_SCROLL_OWNER): void {
  if (scrolling) {
    activeScrollers.add(owner);
    return;
  }
  if (!activeScrollers.delete(owner) || activeScrollers.size > 0) {
    return;
  }
  if (idleWaiters.size === 0) return;
  const waiters = Array.from(idleWaiters);
  idleWaiters.clear();
  for (const notify of waiters) {
    notify();
  }
}

export const waitUntilScrollIdle: Effect.Effect<void> = Effect.suspend(() => {
  if (!isListScrolling()) return Effect.void;
  return Effect.callback<void>((resume) => {
    const onIdle = () => resume(Effect.void);
    idleWaiters.add(onIdle);
    return Effect.sync(() => {
      idleWaiters.delete(onIdle);
    });
  });
});
