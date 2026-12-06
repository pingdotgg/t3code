import { ComposerContextRecord, ForwardCompatibleArray } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { create } from "zustand";

import {
  PersistedComposerFileAttachment,
  PersistedComposerImageAttachment,
} from "./composerDraftStore";
import { createMemoryStorage, type StateStorage } from "./lib/storage";

export const PROMPT_STASH_STORAGE_KEY = "t3code:prompt-stash:v2";
const LEGACY_PROMPT_STASH_STORAGE_KEY = "t3code:prompt-stash:v1";
const PROMPT_STASH_STORAGE_VERSION = 2;

// A sanity bound; storage quota is the real limit and reports its own failure.
export const MAX_STASH_ENTRIES = 100;
// Share localStorage's ~5MB quota with drafts; record oversized attachments in droppedImageNames.
export const MAX_STASH_ENTRY_ATTACHMENT_CHARS = 2_700_000;

const StashEntrySchema = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.String,
  prompt: Schema.String,
  attachments: Schema.Array(PersistedComposerImageAttachment),
  files: Schema.optionalKey(Schema.Array(PersistedComposerFileAttachment)),
  droppedImageNames: Schema.Array(Schema.String),
  unreadableImageNames: Schema.optionalKey(Schema.Array(Schema.String)),
  pendingImageCount: Schema.optionalKey(Schema.Number),
  records: Schema.optionalKey(ForwardCompatibleArray(ComposerContextRecord)),
});
export type PromptStashEntry = typeof StashEntrySchema.Type;

const PersistedPromptStashState = Schema.Struct({
  entries: Schema.Array(StashEntrySchema),
});
type PersistedPromptStashState = typeof PersistedPromptStashState.Type;

const decodePersistedPromptStashState = Schema.decodeUnknownSync(PersistedPromptStashState);

// Encoders cannot survive reload; clear orphaned counts so entries remain restorable.
function clearOrphanedPendingImages(entry: PromptStashEntry): PromptStashEntry {
  if (!entry.pendingImageCount) return entry;
  return {
    ...entry,
    pendingImageCount: 0,
    unreadableImageNames: [
      ...(entry.unreadableImageNames ?? []),
      ...Array.from(
        { length: entry.pendingImageCount },
        (_, index) => `image ${index + 1} (not saved before reload)`,
      ),
    ],
  };
}

export function partitionStashAttachments(
  attachments: ReadonlyArray<PersistedComposerImageAttachment>,
): {
  kept: PersistedComposerImageAttachment[];
  droppedNames: string[];
} {
  const kept: PersistedComposerImageAttachment[] = [];
  const droppedNames: string[] = [];
  let usedChars = 0;
  for (const attachment of attachments) {
    if (usedChars + attachment.dataUrl.length > MAX_STASH_ENTRY_ATTACHMENT_CHARS) {
      droppedNames.push(attachment.name);
      continue;
    }
    usedChars += attachment.dataUrl.length;
    kept.push(attachment);
  }
  return { kept, droppedNames };
}

// Accessing localStorage itself can throw SecurityError before get/set.
function resolveBaseStorage(): { storage: StateStorage; durable: boolean } {
  try {
    if (typeof localStorage !== "undefined") {
      return { storage: localStorage, durable: true };
    }
  } catch {}
  return { storage: createMemoryStorage(), durable: false };
}

const { storage: baseStashStorage, durable: storageIsDurable } = resolveBaseStorage();

const unpersistedFinalizedEntryIds = new Set<string>();

type StoredEntriesReadResult =
  | { readonly status: "ok"; readonly entries: ReadonlyArray<PromptStashEntry> }
  | { readonly status: "missing" }
  | { readonly status: "error" };

function serializeStashEntries(entries: ReadonlyArray<PromptStashEntry>): string {
  return JSON.stringify({
    version: PROMPT_STASH_STORAGE_VERSION,
    state: { entries },
  });
}

// Clear the composer only after a durable write; debounce cannot confirm durability.
function persistEntries(entries: ReadonlyArray<PromptStashEntry>): {
  written: boolean;
  durable: boolean;
} {
  try {
    baseStashStorage.setItem(PROMPT_STASH_STORAGE_KEY, serializeStashEntries(entries));
    unpersistedFinalizedEntryIds.clear();
    return { written: true, durable: storageIsDurable };
  } catch (error) {
    console.error("[PROMPT-STASH] Could not persist stash (storage quota?).", error);
    return { written: false, durable: false };
  }
}

function readStoredEntriesResult(): StoredEntriesReadResult {
  try {
    const raw = baseStashStorage.getItem(PROMPT_STASH_STORAGE_KEY);
    if (typeof raw !== "string" || raw.length === 0) return { status: "missing" };
    const parsed: unknown = JSON.parse(raw);
    const state = (parsed as { state?: unknown } | null)?.state;
    if (!state) return { status: "error" };
    return { status: "ok", entries: decodePersistedPromptStashState(state).entries };
  } catch {
    return { status: "error" };
  }
}

function readPersistedEntries(): ReadonlyArray<PromptStashEntry> | null {
  const read = readStoredEntriesResult();
  return read.status === "ok" ? read.entries.map(clearOrphanedPendingImages) : null;
}

/**
 * Starts each write from storage so other tabs' stashes, takes and finalized images survive.
 * Local encoding and failed finalize writes retain ownership while the stored entry exists.
 */
function latestEntries(memory: ReadonlyArray<PromptStashEntry>): ReadonlyArray<PromptStashEntry> {
  const read = readStoredEntriesResult();
  if (read.status === "error") return memory;
  if (read.status === "missing") {
    unpersistedFinalizedEntryIds.clear();
    return [];
  }
  const stored = read.entries;
  const storedIds = new Set(stored.map((entry) => entry.id));
  for (const id of unpersistedFinalizedEntryIds) {
    if (!storedIds.has(id)) unpersistedFinalizedEntryIds.delete(id);
  }
  const memoryById = new Map(memory.map((entry) => [entry.id, entry]));
  return stored.map((entry) => {
    const local = memoryById.get(entry.id);
    if (
      local &&
      (local.pendingImageCount ||
        entry.pendingImageCount ||
        unpersistedFinalizedEntryIds.has(entry.id))
    ) {
      return local;
    }
    return clearOrphanedPendingImages(entry);
  });
}

interface PromptStashStoreState {
  entries: ReadonlyArray<PromptStashEntry>;
  stashEntry: (entry: PromptStashEntry) => {
    /** True when the stash already holds MAX_STASH_ENTRIES; nothing was written. */
    full: boolean;
    /** False when the write failed outright (e.g. quota or a full stash); nothing was kept. */
    written: boolean;
    /** False for failed writes or in-memory fallback; the entry will not survive reload. */
    durable: boolean;
  };
  /** Reads the latest entry (including cross-tab or finalized updates) without removing it. */
  peekEntry: (entryId: string) => PromptStashEntry | null;
  /** durable=false means removal was not persisted and reload would restore the entry. */
  takeEntry: (entryId: string) => { entry: PromptStashEntry | null; durable: boolean };
  /**
   * Near-quota fallback: temporarily removes `entryId` from durable storage in one synchronous
   * turn, runs `restore`, and immediately restores the stash entry if `isCommitted(result)` is false.
   */
  tryRestoreWithFreedEntry: <T>(
    entryId: string,
    restore: () => T,
    isCommitted: (result: T) => boolean,
  ) => {
    readonly result: T;
    readonly taken: PromptStashEntry | null;
    readonly durable: boolean;
  } | null;
  /** attached=false means the entry disappeared while encoding, so images could not be saved. */
  finalizeEntryImages: (
    entryId: string,
    images: {
      attachments: ReadonlyArray<PersistedComposerImageAttachment>;
      droppedImageNames: ReadonlyArray<string>;
      unreadableImageNames: ReadonlyArray<string>;
    },
  ) => { attached: boolean; durable: boolean };
}

export const usePromptStashStore = create<PromptStashStoreState>()((set, get) => ({
  entries: [],
  stashEntry: (entry) => {
    const currentEntries = latestEntries(get().entries);
    // Never discard a stashed prompt to make room; the user decides what to remove.
    if (currentEntries.length >= MAX_STASH_ENTRIES) {
      return { full: true, written: false, durable: false };
    }
    const nextEntries = [entry, ...currentEntries];
    const { written, durable } = persistEntries(nextEntries);
    // Failed writes must not duplicate the intact composer.
    if (!written) {
      return { full: false, written: false, durable: false };
    }
    set(() => ({ entries: nextEntries }));
    return { full: false, written: true, durable };
  },
  peekEntry: (entryId) => {
    const entries = latestEntries(get().entries);
    return entries.find((candidate) => candidate.id === entryId) ?? null;
  },
  takeEntry: (entryId) => {
    const entries = latestEntries(get().entries);
    const entry = entries.find((candidate) => candidate.id === entryId) ?? null;
    if (!entry) return { entry: null, durable: true };
    const nextEntries = entries.filter((candidate) => candidate.id !== entryId);
    const { durable } = persistEntries(nextEntries);
    unpersistedFinalizedEntryIds.delete(entryId);
    set(() => ({ entries: nextEntries }));
    return { entry, durable };
  },
  tryRestoreWithFreedEntry: (entryId, restore, isCommitted) => {
    if (!storageIsDurable) return null;
    const initialRead = readStoredEntriesResult();
    if (initialRead.status !== "ok") return null;
    const storedEntries = initialRead.entries;
    const originalIndex = storedEntries.findIndex((candidate) => candidate.id === entryId);
    const storedEntry = originalIndex === -1 ? null : (storedEntries[originalIndex] ?? null);
    if (!storedEntry) return null;
    const takenEntry =
      latestEntries(get().entries).find((candidate) => candidate.id === entryId) ??
      clearOrphanedPendingImages(storedEntry);
    const withoutEntry = storedEntries.filter((candidate) => candidate.id !== entryId);
    const trailingOriginalIds = new Set(
      storedEntries.slice(originalIndex + 1).map((candidate) => candidate.id),
    );
    let removedKeyForQuota = false;
    try {
      if (withoutEntry.length === 0) {
        try {
          baseStashStorage.setItem(PROMPT_STASH_STORAGE_KEY, serializeStashEntries([]));
        } catch {
          baseStashStorage.removeItem(PROMPT_STASH_STORAGE_KEY);
          removedKeyForQuota = true;
        }
      } else {
        baseStashStorage.setItem(PROMPT_STASH_STORAGE_KEY, serializeStashEntries(withoutEntry));
      }
    } catch {
      return null;
    }
    const restoreFreedEntry = () => {
      let rollbackPersisted = false;
      try {
        const currentRead = readStoredEntriesResult();
        if (currentRead.status === "error") {
          unpersistedFinalizedEntryIds.add(entryId);
        } else {
          const currentEntries = currentRead.status === "ok" ? [...currentRead.entries] : [];
          if (!currentEntries.some((candidate) => candidate.id === entryId)) {
            const insertAt = currentEntries.findIndex((candidate) =>
              trailingOriginalIds.has(candidate.id),
            );
            if (insertAt === -1) {
              currentEntries.push(storedEntry);
            } else {
              currentEntries.splice(insertAt, 0, storedEntry);
            }
            baseStashStorage.setItem(
              PROMPT_STASH_STORAGE_KEY,
              serializeStashEntries(currentEntries),
            );
          }
          rollbackPersisted = true;
        }
      } catch {
        unpersistedFinalizedEntryIds.add(entryId);
      }
      if (rollbackPersisted) {
        set((state) => ({ entries: latestEntries(state.entries) }));
      }
    };
    let result: ReturnType<typeof restore>;
    try {
      result = restore();
    } catch (error) {
      restoreFreedEntry();
      throw error;
    }
    if (isCommitted(result)) {
      if (removedKeyForQuota && readStoredEntriesResult().status === "missing") {
        try {
          baseStashStorage.setItem(PROMPT_STASH_STORAGE_KEY, serializeStashEntries([]));
        } catch {
          // Storage is full; latestEntries treats a missing key as empty so no tab can resurrect it.
        }
      }
      unpersistedFinalizedEntryIds.delete(entryId);
      set((state) => ({
        entries: latestEntries(state.entries).filter((candidate) => candidate.id !== entryId),
      }));
      return { result, taken: takenEntry, durable: true };
    }
    restoreFreedEntry();
    return { result, taken: null, durable: false };
  },
  finalizeEntryImages: (entryId, images) => {
    const entries = latestEntries(get().entries);
    const index = entries.findIndex((candidate) => candidate.id === entryId);
    const existing = index === -1 ? undefined : entries[index];
    if (!existing) return { attached: false, durable: true };
    const nextEntries = [...entries];
    nextEntries[index] = {
      ...existing,
      attachments: images.attachments,
      droppedImageNames: images.droppedImageNames,
      unreadableImageNames: images.unreadableImageNames,
      pendingImageCount: 0,
    };
    const { written, durable } = persistEntries(nextEntries);
    if (!written) unpersistedFinalizedEntryIds.add(entryId);
    set(() => ({ entries: nextEntries }));
    return { attached: true, durable };
  },
}));

{
  try {
    baseStashStorage.removeItem(LEGACY_PROMPT_STASH_STORAGE_KEY);
  } catch {}
  const persisted = readPersistedEntries();
  if (persisted) {
    usePromptStashStore.setState({ entries: persisted });
  }
  // Storage events fire only for other tabs' writes; a null key means storage was cleared.
  if (storageIsDurable && typeof window !== "undefined") {
    window.addEventListener("storage", (event) => {
      if (event.key !== PROMPT_STASH_STORAGE_KEY && event.key !== null) return;
      usePromptStashStore.setState((state) => ({ entries: latestEntries(state.entries) }));
    });
  }
}

export function writePromptStashStorageForTest(raw: string): void {
  unpersistedFinalizedEntryIds.clear();
  baseStashStorage.setItem(PROMPT_STASH_STORAGE_KEY, raw);
  usePromptStashStore.setState({ entries: readPersistedEntries() ?? [] });
}
