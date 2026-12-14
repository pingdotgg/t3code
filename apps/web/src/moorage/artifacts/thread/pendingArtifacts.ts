import { useSyncExternalStore } from "react";

import type { ThreadArtifact } from "./threadArtifacts";

interface Waiting {
  readonly artifact: ThreadArtifact;
  /** Where in the message its chip goes; at the end without it. */
  readonly at?: number;
}

// Artifacts for a thread's message, until its message box takes them.
const waiting = new Map<string, ReadonlyArray<Waiting>>();
const listeners = new Set<() => void>();
const NONE: ReadonlyArray<Waiting> = [];

const tell = () => {
  for (const listener of listeners) listener();
};

export function sendArtifact(target: string, artifact: ThreadArtifact, at?: number) {
  const entry = at === undefined ? { artifact } : { artifact, at };
  waiting.set(target, [...(waiting.get(target) ?? NONE), entry]);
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
