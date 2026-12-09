import type { HistoryState, RouterHistory } from "@tanstack/react-router";

type BlockedListener = (state: HistoryState) => void;
const listenersByHistory = new WeakMap<RouterHistory, Set<BlockedListener>>();

export function observeNavigationBlockers(history: RouterHistory) {
  if (listenersByHistory.has(history)) return history;
  const listeners = new Set<BlockedListener>();
  listenersByHistory.set(history, listeners);
  const block = history.block.bind(history);
  history.block = (blocker) =>
    block({
      ...blocker,
      blockerFn: async (args) => {
        const blocked = await blocker.blockerFn(args);
        if (blocked) {
          for (const listener of listeners) listener(args.nextLocation.state);
        }
        return blocked;
      },
    });
  return history;
}

export function onNavigationBlocked(history: RouterHistory, listener: BlockedListener) {
  const listeners = listenersByHistory.get(history);
  listeners?.add(listener);
  return () => listeners?.delete(listener);
}
