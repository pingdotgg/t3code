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

  function runAttempt(
    draftKey: string,
    pending: Keys,
    insertAt: InsertAt | undefined,
    begin: ((targetKey: string) => void) | undefined,
    end: ((targetKey: string) => void) | undefined,
    save: (pending: Keys, insertAt?: InsertAt) => Promise<void>,
  ) {
    savingRef.current = true;
    setSavingKeysTargetKey(draftKey);
    let began = false;
    const finish = () => {
      try {
        if (began) end?.(draftKey);
      } finally {
        savingRef.current = false;
        setSavingKeysTargetKey((current) => (current === draftKey ? null : current));
        const queued = queuedSave.current;
        queuedSave.current = null;
        if (queued !== null && isMountedRef.current && queued.targetKey === targetKeyRef.current) {
          const latest = readLatest();
          const nextPending = getPendingKeys(queued.targetKey);
          if (latest.canSave && nextPending.length > 0 && latest.targetKey === queued.targetKey) {
            runAttempt(
              queued.targetKey,
              nextPending,
              queued.insertAt,
              latest.onBegin,
              latest.onEnd,
              latest.runSave,
            );
          }
        }
      }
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

  const secureKeys = (pending: Keys = getPendingKeys(targetKey), insertAt?: InsertAt) => {
    if (!canSave || pending.length === 0) return;
    if (savingRef.current) {
      queuedSave.current = insertAt === undefined ? { targetKey } : { targetKey, insertAt };
      return;
    }
    runAttempt(targetKey, pending, insertAt, onBegin, onEnd, runSave);
  };
  const secureKeysStable = useStableCallback(secureKeys);

  return { savingKeys, secureKeys, secureKeysStable };
}
