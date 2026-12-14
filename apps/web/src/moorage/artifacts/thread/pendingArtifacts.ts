import { useSyncExternalStore } from "react";

import type { ArtifactAddress } from "./artifactFiles";

export interface SentArtifact extends ArtifactAddress {
  readonly title: string;
  /** Where in the message its chip goes; at the end without it. */
  readonly at?: number;
}

// Artifacts for a thread's message, until its message box takes them.
const waiting = new Map<string, ReadonlyArray<SentArtifact>>();
const listeners = new Set<() => void>();
const NONE: ReadonlyArray<SentArtifact> = [];

const tell = () => {
  for (const listener of listeners) listener();
};

export function sendArtifact(target: string, artifact: SentArtifact) {
  waiting.set(target, [...(waiting.get(target) ?? NONE), artifact]);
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
