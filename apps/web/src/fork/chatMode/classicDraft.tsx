import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { CheckIcon } from "lucide-react";
import type { ReactNode } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";

const CLASSIC_THREAD_VALUE = "chat-mode:classic-thread";

const classicDraftAtom = Atom.family((draftId: string) =>
  Atom.make(false).pipe(Atom.keepAlive, Atom.withLabel(`chat-mode-classic-draft:${draftId}`)),
);

export const isClassicDraft = (draftId: string | null): boolean =>
  draftId !== null && appAtomRegistry.get(classicDraftAtom(draftId));

const NO_DRAFT_ATOM = Atom.make(false).pipe(Atom.withLabel("chat-mode-classic-draft:none"));

export function useClassicThreadToggle(draftId: string | null): {
  readonly items: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  readonly owns: (value: string) => boolean;
  readonly select: (value: string) => boolean;
  readonly indicator: (value: string) => ReactNode;
  readonly hint: ReactNode;
} {
  const gt = useGT();
  const available = draftId !== null;
  const atom = draftId === null ? NO_DRAFT_ATOM : classicDraftAtom(draftId);
  const classic = useAtomValue(atom);
  const setClassic = useAtomSet(atom);
  const owns = (value: string) => value === CLASSIC_THREAD_VALUE;
  return {
    items: available ? [{ value: CLASSIC_THREAD_VALUE, label: gt`Classic thread` }] : [],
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
        <p className="mt-1 text-center text-muted-foreground/70 text-xs">{gt`Classic`}</p>
      ) : null,
  };
}
