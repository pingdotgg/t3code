import { useAtomSet, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { CheckIcon } from "lucide-react";
import { Atom } from "effect/reactivity";
import type { ReactNode } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { anychatProject, useAnychatStatus } from "./anychatConnection";

const CLASSIC_THREAD_VALUE = "anychat:classic-thread";

/** Tracks whether a draft starts a Classic T3 thread instead of a Chat thread. */
const classicDraftAtom = Atom.family((draftId: string) =>
  Atom.make(false).pipe(Atom.keepAlive, Atom.withLabel(`anychat-classic-draft:${draftId}`)),
);

/** Returns true when the draft is set to start a Classic thread. */
export const isClassicDraft = (draftId: string): boolean =>
  appAtomRegistry.get(classicDraftAtom(draftId));

const NO_DRAFT_ATOM = Atom.make(false).pipe(Atom.withLabel("anychat-classic-draft:none"));

/**
 * Provides the Classic thread row and hint for the project picker while Chat threads are enabled.
 * Selecting the row toggles the draft between a Chat thread and a Classic thread.
 */
export function useClassicThreadToggle(
  draftId: string | null,
  environmentId: EnvironmentId | null,
): {
  readonly items: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  readonly owns: (value: string) => boolean;
  /** Toggles the draft mode and returns true when `value` is the Classic thread row, or false otherwise. */
  readonly select: (value: string) => boolean;
  readonly indicator: (value: string) => ReactNode;
  readonly hint: ReactNode;
} {
  const available = anychatProject(useAnychatStatus(environmentId)) !== null && draftId !== null;
  const atom = draftId === null ? NO_DRAFT_ATOM : classicDraftAtom(draftId);
  const classic = useAtomValue(atom);
  const setClassic = useAtomSet(atom);
  const owns = (value: string) => value === CLASSIC_THREAD_VALUE;
  return {
    items: available ? [{ value: CLASSIC_THREAD_VALUE, label: "Classic thread" }] : [],
    owns,
    select: (value) => {
      if (!owns(value)) return false;
      setClassic(!classic);
      return true;
    },
    indicator: (value) =>
      owns(value) && classic ? <CheckIcon className="size-4 shrink-0" /> : null,
    hint:
      available && classic ? (
        <p className="mt-1 text-center text-muted-foreground/70 text-xs">Classic</p>
      ) : null,
  };
}
