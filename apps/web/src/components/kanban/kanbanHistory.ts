import { create } from "zustand";

import { decodeKanbanBoardState, type KanbanBoardState, useKanbanStore } from "./kanbanStore";

/**
 * Every state the board's cards went through on this device, kept 30 days in IndexedDB, so a
 * change by hand or by the board's AI can be undone, redone, or restored from a dated list.
 */
export type KanbanHistoryKind = "initial" | "change" | "ai" | "restore";

export interface KanbanHistoryEntry {
  readonly id: number;
  readonly at: string;
  readonly kind: KanbanHistoryKind;
  /** What the board's AI said, or the date restored from. */
  readonly detail: string | null;
}

interface StoredEntry extends Omit<KanbanHistoryEntry, "id"> {
  readonly id?: number;
  readonly state: KanbanBoardState;
}

const DB_NAME = "noeharness-kanban-history";
const STORE = "snapshots";
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** Edits that land together, such as an AI reply's operations, make one entry. */
const COALESCE_MS = 400;

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE, { keyPath: "id", autoIncrement: true });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return dbPromise;
}

function run<T>(
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const request = action(db.transaction(STORE, mode).objectStore(STORE));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      }),
  );
}

interface HistoryState {
  readonly entries: ReadonlyArray<KanbanHistoryEntry>;
  /** The entry the board shows; the last one unless the user undid something. */
  readonly cursor: number;
  readonly ready: boolean;
}

export const useKanbanHistory = create<HistoryState>()(() => ({
  entries: [],
  cursor: -1,
  ready: false,
}));

let applying = false;
let pending: { kind: KanbanHistoryKind; detail: string | null } | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

const boardOf = (): KanbanBoardState => {
  const { cards, overrides } = useKanbanStore.getState();
  return { cards, overrides };
};

async function record(kind: KanbanHistoryKind, detail: string | null): Promise<void> {
  const { entries, cursor } = useKanbanHistory.getState();
  // A change after an undo drops the states it undid, as in any editor.
  const dropped = entries.slice(cursor + 1);
  await Promise.all(dropped.map((entry) => run("readwrite", (store) => store.delete(entry.id))));
  const stored: StoredEntry = { at: new Date().toISOString(), kind, detail, state: boardOf() };
  const id = Number(await run("readwrite", (store) => store.add(stored)));
  const kept = [...entries.slice(0, cursor + 1), { id, at: stored.at, kind, detail }];
  useKanbanHistory.setState({ entries: kept, cursor: kept.length - 1 });
}

function flush() {
  if (timer !== null) clearTimeout(timer);
  timer = null;
  const next = pending;
  pending = null;
  if (next !== null) void record(next.kind, next.detail);
}

function schedule(kind: KanbanHistoryKind, detail: string | null) {
  // An AI reply's label wins over the plain edits it is made of.
  if (pending === null || pending.kind === "change") pending = { kind, detail };
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(flush, COALESCE_MS);
}

/** Runs `change` and records what it did as one entry, labeled as the board AI's work. */
export function recordKanbanAiChange(detail: string, change: () => void) {
  change();
  schedule("ai", detail);
}

async function restore(index: number, asNewEntry: boolean) {
  flush();
  const entry = useKanbanHistory.getState().entries[index];
  if (entry === undefined) return;
  const stored = await run<StoredEntry | undefined>("readonly", (store) => store.get(entry.id));
  const state = decodeKanbanBoardState(stored?.state);
  if (state === null) return;
  applying = true;
  try {
    useKanbanStore.getState().restoreBoard(state);
  } finally {
    applying = false;
  }
  if (asNewEntry) await record("restore", entry.at);
  else useKanbanHistory.setState({ cursor: index });
}

export const kanbanHistory = {
  undo: () => {
    const { cursor } = useKanbanHistory.getState();
    if (cursor > 0) void restore(cursor - 1, false);
  },
  redo: () => {
    const { cursor, entries } = useKanbanHistory.getState();
    if (cursor < entries.length - 1) void restore(cursor + 1, false);
  },
  /** Brings back a dated state as a new entry, so the restore itself can be undone. */
  restore: (id: number) => {
    const index = useKanbanHistory.getState().entries.findIndex((entry) => entry.id === id);
    if (index !== -1) void restore(index, true);
  },
};

let started = false;

/** Loads the kept entries, drops those past 30 days, and starts recording board changes. */
export function startKanbanHistory() {
  if (started || typeof indexedDB === "undefined") return;
  started = true;
  const cutoff = new Date(Date.now() - RETENTION_MS).toISOString();
  // The desktop app reads the board from a file, so the store may still be empty here.
  const hydrated = useKanbanStore.persist.hasHydrated()
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        const stop = useKanbanStore.persist.onFinishHydration(() => {
          stop();
          resolve();
        });
      });
  void hydrated
    .then(() => run<StoredEntry[]>("readonly", (store) => store.getAll()))
    .then(async (all) => {
      const expired = all.filter((entry) => entry.at < cutoff);
      await Promise.all(
        expired.map((entry) => run("readwrite", (store) => store.delete(entry.id ?? -1))),
      );
      const entries = all
        .filter((entry) => entry.at >= cutoff && entry.id !== undefined)
        .map(({ id, at, kind, detail }) => ({ id: id ?? -1, at, kind, detail }));
      useKanbanHistory.setState({ entries, cursor: entries.length - 1, ready: true });
      const last = all.findLast((entry) => entry.at >= cutoff);
      // Cards changed while the board was closed, such as a thread started from one.
      if (last === undefined) await record("initial", null);
      else if (JSON.stringify(last.state) !== JSON.stringify(boardOf())) schedule("change", null);
    })
    .catch(() => useKanbanHistory.setState({ ready: false }));
  void hydrated.then(() =>
    useKanbanStore.subscribe((state, previous) => {
      if (applying) return;
      if (state.cards === previous.cards && state.overrides === previous.overrides) return;
      schedule("change", null);
    }),
  );
}
