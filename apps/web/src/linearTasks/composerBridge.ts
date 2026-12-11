/**
 * Which composer Linear tasks read from and write into: the most recently mounted foreground
 * composer. Side chats and threads kept mounted out of sight never register.
 */
import { useEffect } from "react";
import { create } from "zustand";

import {
  type ComposerThreadTarget,
  readComposerDraftPrompt,
  resolveLiveComposerDraftTarget,
  useComposerDraftStore,
} from "~/composerDraftStore";

interface Registration {
  readonly id: number;
  readonly target: ComposerThreadTarget;
}

const useRegistrations = create<{ readonly stack: ReadonlyArray<Registration> }>(() => ({
  stack: [],
}));
let nextId = 0;

export function useRegisterLinearComposerTarget(target: ComposerThreadTarget, enabled: boolean) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds this composer's registry entry while it is mounted in the foreground
  useEffect(() => {
    if (!enabled) return;
    const registration = { id: nextId++, target };
    useRegistrations.setState((state) => ({ stack: [...state.stack, registration] }));
    return () =>
      useRegistrations.setState((state) => ({
        stack: state.stack.filter((item) => item.id !== registration.id),
      }));
  }, [target, enabled]);
}

const activeTarget = () => {
  const { stack } = useRegistrations.getState();
  const top = stack.at(-1);
  return top ? resolveLiveComposerDraftTarget(top.target) : null;
};

export const useHasActiveComposer = () => useRegistrations((state) => state.stack.length > 0);

export function readActivePrompt(): string {
  const target = activeTarget();
  return target ? (readComposerDraftPrompt(target) ?? "") : "";
}

export function replaceActivePrompt(prompt: string): boolean {
  const target = activeTarget();
  if (!target) return false;
  useComposerDraftStore.getState().setPrompt(target, prompt);
  return true;
}

/** Appends `text` after the current draft, separated by a blank line. */
export function appendToActivePrompt(text: string): boolean {
  const current = readActivePrompt().trimEnd();
  return replaceActivePrompt(current ? `${current}\n\n${text}` : text);
}
