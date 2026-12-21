import { type RefObject, useLayoutEffect, useRef, useState } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { useStableCallback } from "../../hooks/useStableCallback";
import type { PastedKey } from "./PastedSecretChips";

type Keys = readonly PastedKey[];
const empty: Keys = [];
// Pending values must survive composer remounts but never enter persisted drafts or undo history.
const useKeys = create<ReadonlyMap<string, { draft: string; keys: Keys }>>(() => new Map());

export function usePendingKeyOwners() {
  return useKeys(useShallow((state) => new Set(state.keys())));
}

export function pendingKeyOwners() {
  return useKeys.getState().keys();
}

export function getPendingKeys(owner: string) {
  return useKeys.getState().get(owner)?.keys ?? empty;
}

export function hasPendingKeys(owner: string) {
  return useKeys.getState().has(owner);
}

// Discarding a draft can leave a save in flight and a new key with the same numeric id.
export function isPendingKey(owner: string, key: PastedKey) {
  return useKeys.getState().get(owner)?.keys.includes(key) ?? false;
}

export function appendPendingKeys(current: Keys, incoming: readonly Omit<PastedKey, "id">[]): Keys {
  const firstId = (current.at(-1)?.id ?? 0) + 1;
  return [...current, ...incoming.map((key, index) => ({ ...key, id: firstId + index }))];
}

export function movePendingKeys(source: string, target: string) {
  const state = useKeys.getState();
  const entry = state.get(source);
  if (!entry || source === target) return false;
  const next = new Map(state);
  next.delete(source);
  next.set(target, {
    draft: target,
    keys: appendPendingKeys(state.get(target)?.keys ?? empty, entry.keys),
  });
  useKeys.setState(next, true);
  return true;
}

export function usePendingKeys(draft: string, owner: string) {
  const keys = useKeys((state) => state.get(owner)?.keys ?? empty);
  const update = (change: (current: Keys) => Keys, target = owner) => {
    useKeys.setState((state) => {
      const next = new Map(state);
      const updated = change(state.get(target)?.keys ?? empty);
      if (updated.length) next.set(target, { draft, keys: updated });
      else next.delete(target);
      return next;
    }, true);
  };
  return [keys, update] as const;
}

export function clearPendingKeysWhere(matches: (draft: string, owner: string) => boolean) {
  const state = useKeys.getState();
  if (state.size)
    useKeys.setState(
      new Map([...state].filter(([owner, entry]) => !matches(entry.draft, owner))),
      true,
    );
}

function runPastedSecretAttempt<InsertAt>({
  draftKey,
  pending,
  insertAt,
  begin,
  end,
  save,
  savingRef,
  setSavingKeysTargetKey,
  queuedSave,
  isMountedRef,
  targetKeyRef,
  readLatest,
}: {
  readonly draftKey: string;
  readonly pending: Keys;
  readonly insertAt: InsertAt | undefined;
  readonly begin: ((targetKey: string) => void) | undefined;
  readonly end: ((targetKey: string) => void) | undefined;
  readonly save: (pending: Keys, insertAt?: InsertAt) => Promise<void>;
  readonly savingRef: RefObject<boolean>;
  readonly setSavingKeysTargetKey: (
    update: string | null | ((current: string | null) => string | null),
  ) => void;
  readonly queuedSave: RefObject<{
    readonly targetKey: string;
    readonly insertAt?: InsertAt;
  } | null>;
  readonly isMountedRef: RefObject<boolean>;
  readonly targetKeyRef: RefObject<string>;
  readonly readLatest: () => {
    readonly targetKey: string;
    readonly canSave: boolean;
    readonly onBegin: ((targetKey: string) => void) | undefined;
    readonly onEnd: ((targetKey: string) => void) | undefined;
    readonly runSave: (pending: Keys, insertAt?: InsertAt) => Promise<void>;
  };
}) {
  savingRef.current = true;
  setSavingKeysTargetKey(draftKey);
  let began = false;
  const finish = () => {
    let endError: unknown;
    let hasEndError = false;
    if (began && end) {
      try {
        end(draftKey);
      } catch (error) {
        endError = error;
        hasEndError = true;
      }
    }
    savingRef.current = false;
    setSavingKeysTargetKey((current) => (current === draftKey ? null : current));
    const queued = queuedSave.current;
    queuedSave.current = null;
    if (queued !== null && isMountedRef.current && queued.targetKey === targetKeyRef.current) {
      const latest = readLatest();
      const nextPending = getPendingKeys(queued.targetKey);
      if (latest.canSave && nextPending.length > 0 && latest.targetKey === queued.targetKey) {
        runPastedSecretAttempt({
          draftKey: queued.targetKey,
          pending: nextPending,
          insertAt: queued.insertAt,
          begin: latest.onBegin,
          end: latest.onEnd,
          save: latest.runSave,
          savingRef,
          setSavingKeysTargetKey,
          queuedSave,
          isMountedRef,
          targetKeyRef,
          readLatest,
        });
      }
    }
    if (hasEndError) throw endError;
  };
  let promise: Promise<void>;
  try {
    begin?.(draftKey);
    began = true;
    promise = save(pending, insertAt);
  } catch {
    finish();
    return;
  }
  void promise.catch(() => {}).finally(finish);
}

/**
 * Serializes secret saves across a mounted composer while isolating busy state and queued
 * follow-ups to the draft target that requested them.
 */
export function usePastedSecretSaveQueue<InsertAt>({
  targetKey,
  canSave,
  isMountedRef,
  targetKeyRef,
  onBegin,
  onEnd,
  runSave,
}: {
  readonly targetKey: string;
  readonly canSave: boolean;
  readonly isMountedRef: RefObject<boolean>;
  readonly targetKeyRef: RefObject<string>;
  readonly onBegin?: (targetKey: string) => void;
  readonly onEnd?: (targetKey: string) => void;
  readonly runSave: (pending: Keys, insertAt?: InsertAt) => Promise<void>;
}) {
  const [savingKeysTargetKey, setSavingKeysTargetKey] = useState<string | null>(null);
  const savingKeys = savingKeysTargetKey === targetKey;
  const savingRef = useRef(false);
  const queuedSave = useRef<{
    readonly targetKey: string;
    readonly insertAt?: InsertAt;
  } | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drop queued secret saves for a previous draft after switching threads
  useLayoutEffect(() => {
    if (queuedSave.current !== null && queuedSave.current.targetKey !== targetKey) {
      queuedSave.current = null;
    }
  }, [targetKey]);

  const readLatest = useStableCallback(() => ({
    targetKey,
    canSave,
    onBegin,
    onEnd,
    runSave,
  }));

  const secureKeys = (pending: Keys = getPendingKeys(targetKey), insertAt?: InsertAt) => {
    if (!canSave || pending.length === 0) return;
    if (savingRef.current) {
      queuedSave.current = insertAt === undefined ? { targetKey } : { targetKey, insertAt };
      return;
    }
    runPastedSecretAttempt({
      draftKey: targetKey,
      pending,
      insertAt,
      begin: onBegin,
      end: onEnd,
      save: runSave,
      savingRef,
      setSavingKeysTargetKey,
      queuedSave,
      isMountedRef,
      targetKeyRef,
      readLatest,
    });
  };
  const secureKeysStable = useStableCallback(secureKeys);

  return { savingKeys, secureKeys, secureKeysStable };
}
