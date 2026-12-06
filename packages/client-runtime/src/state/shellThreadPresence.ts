import type { ThreadId } from "@t3tools/contracts";
import type * as EnvironmentSupervisor from "../connection/supervisor.ts";

type Listener = () => void;

const listenersBySupervisor = new WeakMap<
  EnvironmentSupervisor.EnvironmentSupervisor["Service"],
  Map<ThreadId, Set<Listener>>
>();

export function onShellThreadAppeared(
  supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"],
  threadId: ThreadId,
  listener: Listener,
): () => void {
  let byThread = listenersBySupervisor.get(supervisor);
  if (byThread === undefined) {
    byThread = new Map();
    listenersBySupervisor.set(supervisor, byThread);
  }
  let listeners = byThread.get(threadId);
  if (listeners === undefined) {
    listeners = new Set();
    byThread.set(threadId, listeners);
  }
  listeners.add(listener);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    listeners.delete(listener);
    if (listeners.size === 0) {
      byThread.delete(threadId);
      if (byThread.size === 0 && listenersBySupervisor.get(supervisor) === byThread) {
        listenersBySupervisor.delete(supervisor);
      }
    }
  };
}

export function hasWatchedShellThreads(
  supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"],
): boolean {
  const byThread = listenersBySupervisor.get(supervisor);
  return byThread !== undefined && byThread.size > 0;
}

export function notifyShellThreadsAppeared(
  supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"],
  hasThread: (threadId: ThreadId) => boolean,
): void {
  const byThread = listenersBySupervisor.get(supervisor);
  if (byThread === undefined || byThread.size === 0) return;
  const toNotify: Listener[] = [];
  for (const [threadId, listeners] of byThread) {
    if (!hasThread(threadId)) continue;
    for (const listener of listeners) {
      toNotify.push(listener);
    }
  }
  for (const listener of toNotify) {
    listener();
  }
}
