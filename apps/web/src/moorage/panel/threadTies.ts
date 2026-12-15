import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentId,
  MoorageWorkThreadHow,
  MoorageWorkThreadTie,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";

import { useComposerDraftStore } from "~/composerDraftStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadShells } from "~/state/threads";

export const HOW_LABEL: Record<MoorageWorkThreadHow, string> = {
  filed: "Filed here",
  worked_on: "Worked on here",
  handed: "Handed to another thread",
};

type Tied = Pick<MoorageWorkThreadTie, "environmentId" | "threadId">;

/**
 * A draft can move to another server before it is sent and keeps its thread id, so a tie names
 * its thread by that id; the server it was tied on is where to look when the id is nowhere else.
 */
export const tiedTo = (thread: ScopedThreadRef) => (tie: Tied) => tie.threadId === thread.threadId;

const shellServerAtom = Atom.family((threadId: string) =>
  Atom.make(
    (get): EnvironmentId | null =>
      get(environmentThreadShells.quietThreadShellsAtom).find((shell) => shell.id === threadId)
        ?.environmentId ?? null,
  ),
);

type Drafts = ReturnType<typeof useComposerDraftStore.getState>;

const draftServerOf = (drafts: Drafts, threadId: string) =>
  Object.values(drafts.draftThreadsByThreadKey).find((draft) => draft.threadId === threadId)
    ?.environmentId ?? null;

/** Where the tied thread is now. */
export function useTiedThreadRef(tie: Tied): ScopedThreadRef {
  const shellServer = useAtomValue(shellServerAtom(tie.threadId));
  const draftServer = useComposerDraftStore((drafts) => draftServerOf(drafts, tie.threadId));
  return scopeThreadRef(shellServer ?? draftServer ?? tie.environmentId, tie.threadId);
}

/** Opens a tied thread; its route also opens a draft not sent yet, or an older thread. */
export function useOpenTiedThread() {
  const navigate = useNavigate();
  return (tie: Tied) => {
    const environmentId =
      appAtomRegistry.get(shellServerAtom(tie.threadId)) ??
      draftServerOf(useComposerDraftStore.getState(), tie.threadId) ??
      tie.environmentId;
    void navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId: tie.threadId },
    });
  };
}
