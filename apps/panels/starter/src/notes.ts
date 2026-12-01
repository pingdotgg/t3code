export type NoteTone = "info" | "success" | "warning";

export type Note = {
  readonly id: number;
  readonly text: string;
  readonly tone: NoteTone;
};

type Listener = () => void;

const byOwner = new Map<string, readonly Note[]>();
const listeners = new Set<Listener>();
let nextId = 1;
const EMPTY: readonly Note[] = [];

/** Notes are kept per Conn `ownerKey`, so each thread gets its own list. */
export const notesStore = {
  list(ownerKey: string): readonly Note[] {
    return byOwner.get(ownerKey) ?? EMPTY;
  },
  add(ownerKey: string, text: string, tone: NoteTone): Note {
    const note = { id: nextId++, text, tone };
    byOwner.set(ownerKey, [...notesStore.list(ownerKey), note]);
    for (const listener of listeners) listener();
    return note;
  },
  subscribe(listener: Listener): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  reset(): void {
    byOwner.clear();
    nextId = 1;
    for (const listener of listeners) listener();
  },
};
