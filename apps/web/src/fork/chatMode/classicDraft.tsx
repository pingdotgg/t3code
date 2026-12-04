import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { CheckIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";

const CLASSIC_THREAD_VALUE = "chat-mode:classic-thread";
export const CLASSIC_DRAFTS_STORAGE_KEY = "t3code:chat-mode-classic-drafts:v1";

function readStoredClassicDraftIds(): Set<string> {
  if (typeof localStorage === "undefined") return new Set();
  try {
    const raw = localStorage.getItem(CLASSIC_DRAFTS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.filter((entry): entry is string => typeof entry === "string" && entry.length > 0),
    );
  } catch {
    return new Set();
  }
}

function writeStoredClassicDraftIds(ids: ReadonlySet<string>): void {
  if (typeof localStorage === "undefined") return;
  try {
    if (ids.size === 0) {
      localStorage.removeItem(CLASSIC_DRAFTS_STORAGE_KEY);
    } else {
      localStorage.setItem(CLASSIC_DRAFTS_STORAGE_KEY, JSON.stringify([...ids]));
    }
  } catch {
    // Ignore storage quota / disabled storage errors; in-memory state stays authoritative.
  }
}

function draftStillExists(draftId: string): boolean {
  const state = useComposerDraftStore.getState();
  return (
    state.draftThreadsByThreadKey[draftId] !== undefined ||
    state.draftsByThreadKey[draftId] !== undefined
  );
}

function loadPrunedClassicDraftIds(): ReadonlySet<string> {
  const stored = readStoredClassicDraftIds();
  if (stored.size === 0) return stored;
  const pruned = new Set<string>();
  for (const id of stored) {
    if (draftStillExists(id)) {
      pruned.add(id);
    }
  }
  if (pruned.size !== stored.size) {
    writeStoredClassicDraftIds(pruned);
  }
  return pruned;
}

const classicDraftIdsAtom = Atom.make<ReadonlySet<string>>(loadPrunedClassicDraftIds()).pipe(
  Atom.keepAlive,
  Atom.withLabel("chat-mode-classic-drafts"),
);

function setClassicDraftIds(next: ReadonlySet<string>): void {
  appAtomRegistry.set(classicDraftIdsAtom, next);
  writeStoredClassicDraftIds(next);
}

export function hydrateClassicDraftsFromStorage(): void {
  appAtomRegistry.set(classicDraftIdsAtom, loadPrunedClassicDraftIds());
}

useComposerDraftStore.subscribe((next, prev) => {
  if (next.draftThreadsByThreadKey === prev.draftThreadsByThreadKey) return;
  const current = appAtomRegistry.get(classicDraftIdsAtom);
  if (current.size === 0) return;
  let changed = false;
  const updated = new Set(current);
  for (const draftId of Object.keys(prev.draftThreadsByThreadKey)) {
    if (
      next.draftThreadsByThreadKey[draftId] === undefined &&
      next.draftsByThreadKey[draftId] === undefined &&
      updated.delete(draftId)
    ) {
      changed = true;
    }
  }
  if (changed) {
    setClassicDraftIds(updated);
  }
});

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== CLASSIC_DRAFTS_STORAGE_KEY) return;
    appAtomRegistry.set(classicDraftIdsAtom, readStoredClassicDraftIds());
  });
}

export const isClassicDraft = (draftId: string | null): boolean =>
  draftId !== null && appAtomRegistry.get(classicDraftIdsAtom).has(draftId);

export function useIsChatDraft(draftId: string | null): boolean {
  const classicDraftIds = useAtomValue(classicDraftIdsAtom);
  return draftId !== null && !classicDraftIds.has(draftId);
}

export function useClassicThreadToggle(draftId: string | null): {
  readonly items: ReadonlyArray<{ readonly value: string; readonly label: string }>;
  readonly owns: (value: string) => boolean;
  readonly select: (value: string) => boolean;
  readonly indicator: (value: string) => ReactNode;
  readonly hint: ReactNode;
} {
  const gt = useGT();
  const available = draftId !== null;
  const classicDraftIds = useAtomValue(classicDraftIdsAtom);
  const classic = draftId !== null && classicDraftIds.has(draftId);
  const owns = (value: string) => value === CLASSIC_THREAD_VALUE;
  return {
    items: available ? [{ value: CLASSIC_THREAD_VALUE, label: gt`Classic thread` }] : [],
    owns,
    select: (value) => {
      if (!owns(value) || draftId === null) return false;
      const next = new Set(appAtomRegistry.get(classicDraftIdsAtom));
      if (classic) {
        next.delete(draftId);
      } else {
        next.add(draftId);
      }
      setClassicDraftIds(next);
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
