import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { CheckIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";

const CLASSIC_THREAD_VALUE = "chat-mode:classic-thread";
const CLASSIC_DRAFT_STORAGE_KEY_PREFIX = "t3code:classic-draft:";

export function classicDraftStorageKey(draftId: string): string {
  return `${CLASSIC_DRAFT_STORAGE_KEY_PREFIX}${draftId}`;
}

function readStoredClassicDraftIds(): Set<string> {
  const ids = new Set<string>();
  if (typeof localStorage === "undefined") return ids;
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key === null || !key.startsWith(CLASSIC_DRAFT_STORAGE_KEY_PREFIX)) continue;
      const draftId = key.slice(CLASSIC_DRAFT_STORAGE_KEY_PREFIX.length);
      if (draftId.length > 0 && localStorage.getItem(key) === "1") {
        ids.add(draftId);
      }
    }
  } catch {
    // Ignore disabled storage errors; in-memory state stays authoritative.
  }
  return ids;
}

function writeClassicDraftFlag(draftId: string, classic: boolean): void {
  if (typeof localStorage === "undefined") return;
  try {
    const key = classicDraftStorageKey(draftId);
    if (classic) {
      localStorage.setItem(key, "1");
    } else {
      localStorage.removeItem(key);
    }
  } catch {
    // Ignore storage quota / disabled storage errors; in-memory state stays authoritative.
  }
}

const classicDraftIdsAtom = Atom.make<ReadonlySet<string>>(readStoredClassicDraftIds()).pipe(
  Atom.keepAlive,
  Atom.withLabel("chat-mode-classic-drafts"),
);

export function setClassicDraft(draftId: string, classic: boolean): void {
  const prev = appAtomRegistry.get(classicDraftIdsAtom);
  if (prev.has(draftId) !== classic) {
    const next = new Set(prev);
    if (classic) {
      next.add(draftId);
    } else {
      next.delete(draftId);
    }
    appAtomRegistry.set(classicDraftIdsAtom, next);
  }
  writeClassicDraftFlag(draftId, classic);
}

export function hydrateClassicDraftsFromStorage(): void {
  appAtomRegistry.set(classicDraftIdsAtom, readStoredClassicDraftIds());
}

export function markClassicDraftForTest(draftId: string): Disposable {
  setClassicDraft(draftId, true);
  return {
    [Symbol.dispose]: () => {
      setClassicDraft(draftId, false);
    },
  };
}

useComposerDraftStore.subscribe((next, prev) => {
  if (next.draftThreadsByThreadKey === prev.draftThreadsByThreadKey) return;
  const current = appAtomRegistry.get(classicDraftIdsAtom);
  if (current.size === 0) return;
  const removed: string[] = [];
  for (const draftId of Object.keys(prev.draftThreadsByThreadKey)) {
    if (
      next.draftThreadsByThreadKey[draftId] === undefined &&
      next.draftsByThreadKey[draftId] === undefined &&
      current.has(draftId)
    ) {
      removed.push(draftId);
    }
  }
  if (removed.length === 0) return;
  const updated = new Set(current);
  for (const draftId of removed) {
    updated.delete(draftId);
    writeClassicDraftFlag(draftId, false);
  }
  appAtomRegistry.set(classicDraftIdsAtom, updated);
});

function readClassicDraftFlag(key: string, fallback: boolean): boolean {
  if (typeof localStorage === "undefined") return fallback;
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return fallback;
  }
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.storageArea !== null && event.storageArea !== window.localStorage) return;
    if (event.key === null) {
      appAtomRegistry.set(classicDraftIdsAtom, readStoredClassicDraftIds());
      return;
    }
    if (!event.key.startsWith(CLASSIC_DRAFT_STORAGE_KEY_PREFIX)) return;
    const draftId = event.key.slice(CLASSIC_DRAFT_STORAGE_KEY_PREFIX.length);
    if (draftId.length === 0) return;
    const prev = appAtomRegistry.get(classicDraftIdsAtom);
    const nextClassic = readClassicDraftFlag(event.key, event.newValue === "1");
    if (prev.has(draftId) === nextClassic) return;
    const next = new Set(prev);
    if (nextClassic) {
      next.add(draftId);
    } else {
      next.delete(draftId);
    }
    appAtomRegistry.set(classicDraftIdsAtom, next);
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
  readonly standaloneControl: ReactNode;
} {
  const gt = useGT();
  const available = draftId !== null;
  const classicDraftIds = useAtomValue(classicDraftIdsAtom);
  const classic = draftId !== null && classicDraftIds.has(draftId);
  const owns = (value: string) => value === CLASSIC_THREAD_VALUE;
  const toggle = () => {
    if (draftId === null) return;
    setClassicDraft(draftId, !appAtomRegistry.get(classicDraftIdsAtom).has(draftId));
  };
  const hint =
    available && classic ? (
      <p className="mt-1 text-center text-muted-foreground/70 text-xs">{gt`Classic`}</p>
    ) : null;
  return {
    items: available ? [{ value: CLASSIC_THREAD_VALUE, label: gt`Classic thread` }] : [],
    owns,
    select: (value) => {
      if (!owns(value) || draftId === null) return false;
      toggle();
      return true;
    },
    indicator: (value) =>
      owns(value) && classic ? <CheckIcon className="size-4 shrink-0" /> : null,
    hint,
    standaloneControl: available ? (
      <div className="flex flex-col items-center">
        {hint}
        <button
          type="button"
          aria-pressed={classic}
          onClick={toggle}
          className="pointer-events-auto mt-1 inline-flex cursor-pointer items-center gap-1 text-muted-foreground/60 text-xs transition-colors hover:text-muted-foreground"
        >
          {classic ? <CheckIcon className="size-3 shrink-0" /> : null}
          <span>{gt`Classic thread`}</span>
        </button>
      </div>
    ) : null,
  };
}
