import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useSyncExternalStore } from "react";

export interface SubagentPeekTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title?: string;
  readonly parentRef?: ScopedThreadRef;
}

let currentTarget: SubagentPeekTarget | null = null;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function openSubagentPeek(target: SubagentPeekTarget): void {
  currentTarget = target;
  emit();
}

export function closeSubagentPeek(): void {
  if (currentTarget === null) return;
  currentTarget = null;
  emit();
}

export function getSubagentPeekTarget(): SubagentPeekTarget | null {
  return currentTarget;
}

export function subscribeSubagentPeek(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSubagentPeekTarget(): SubagentPeekTarget | null {
  return useSyncExternalStore(subscribeSubagentPeek, getSubagentPeekTarget, getSubagentPeekTarget);
}
