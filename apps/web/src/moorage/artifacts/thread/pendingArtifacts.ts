import { useSyncExternalStore } from "react";

import type { ThreadArtifact } from "./threadArtifacts";

// Artifacts sent to a thread, until that thread's message box takes them.
const waiting = new Map<string, ReadonlyArray<ThreadArtifact>>();
const listeners = new Set<() => void>();
const NONE: ReadonlyArray<ThreadArtifact> = [];

const tell = () => {
  for (const listener of listeners) listener();
};

export function sendArtifact(target: string, artifact: ThreadArtifact) {
  waiting.set(target, [...(waiting.get(target) ?? []), artifact]);
  tell();
}

export function takeArtifacts(target: string) {
  const artifacts = waiting.get(target) ?? NONE;
  if (waiting.delete(target)) tell();
  return artifacts;
}

export function useWaitingArtifacts(target: string) {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => waiting.get(target) ?? NONE,
  );
}
