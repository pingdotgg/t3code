import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";

const KEY_PREFIX = "t3code:html-render-state:v1:";
const INDEX_KEY = "t3code:html-render-state-index:v1";
// States are usually tiny; the budget keeps a few large ones from crowding out other app storage.
const MAX_TOTAL_LENGTH = 512 * 1024;
const MAX_ENTRIES = 200;

type Index = Array<readonly [key: string, length: number]>;

// Holds states the browser would not store (no storage, or over quota) for this session.
const memory = new Map<string, string>();
type Listener = (state: string, source: unknown) => void;
const listeners = new Map<string, Set<Listener>>();

function remember(key: string, state: string): void {
  memory.delete(key);
  memory.set(key, state);
  let total = 0;
  for (const value of memory.values()) total += value.length;
  for (const [oldest, value] of memory) {
    if (memory.size <= 1 || (memory.size <= MAX_ENTRIES && total <= MAX_TOTAL_LENGTH)) break;
    memory.delete(oldest);
    total -= value.length;
  }
}

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function readIndex(store: Storage): Index {
  let index: Index = [];
  try {
    const parsed: unknown = JSON.parse(store.getItem(INDEX_KEY) ?? "[]");
    if (Array.isArray(parsed)) {
      index = parsed.filter(
        (entry): entry is Index[number] =>
          Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "number",
      );
    }
  } catch {}
  // Tabs writing at once can drop each other's keys from the index; those count as oldest.
  const indexed = new Set(index.map(([key]) => key));
  const orphans: Index = [];
  for (let i = 0; i < store.length; i++) {
    const stored = store.key(i);
    const key = stored?.startsWith(KEY_PREFIX) ? stored.slice(KEY_PREFIX.length) : null;
    if (key !== null && !indexed.has(key)) {
      orphans.push([key, store.getItem(KEY_PREFIX + key)?.length ?? 0]);
    }
  }
  return [...orphans, ...index];
}

/** The page's state is kept per HTML render, so a render shown twice shares it. */
export function htmlRenderStateKey(threadRef: ScopedThreadRef, renderId: string): string {
  return `${scopedThreadKey(threadRef)}:${renderId}`;
}

export function readHtmlRenderState(key: string): string | null {
  const remembered = memory.get(key);
  if (remembered !== undefined) return remembered;
  try {
    return storage()?.getItem(KEY_PREFIX + key) ?? null;
  } catch {
    return null;
  }
}

/** Lets every mounted view of a render (inline and fullscreen) follow the others' changes. */
export function subscribeHtmlRenderState(key: string, listener: Listener): () => void {
  const keyListeners = listeners.get(key) ?? new Set();
  listeners.set(key, keyListeners);
  keyListeners.add(listener);
  return () => {
    keyListeners.delete(listener);
    if (keyListeners.size === 0 && listeners.get(key) === keyListeners) listeners.delete(key);
  };
}

/**
 * Keeps the most recently written states within the storage budget, dropping the oldest first,
 * and tells the render's other views. `source` is the writer's window, which is not told.
 */
export function writeHtmlRenderState(key: string, state: string, source?: unknown): void {
  // Views echo states they are given, so an unchanged state stops here.
  if (readHtmlRenderState(key) === state) return;
  persist(key, state);
  for (const listener of listeners.get(key) ?? []) listener(state, source);
}

function persist(key: string, state: string): void {
  const store = storage();
  if (store === null) {
    remember(key, state);
    return;
  }
  const index = readIndex(store).filter(([entry]) => entry !== key);
  index.push([key, state.length]);
  let total = index.reduce((sum, [, length]) => sum + length, 0);
  while (index.length > 1 && (index.length > MAX_ENTRIES || total > MAX_TOTAL_LENGTH)) {
    const [evicted, length] = index.shift()!;
    total -= length;
    memory.delete(evicted);
    try {
      store.removeItem(KEY_PREFIX + evicted);
    } catch {}
  }
  try {
    store.setItem(INDEX_KEY, JSON.stringify(index));
    store.setItem(KEY_PREFIX + key, state);
    memory.delete(key);
  } catch {
    try {
      store.removeItem(KEY_PREFIX + key);
    } catch {}
    remember(key, state);
  }
}
