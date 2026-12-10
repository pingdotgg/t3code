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

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function readIndex(store: Storage): Index {
  try {
    const index: unknown = JSON.parse(store.getItem(INDEX_KEY) ?? "[]");
    return Array.isArray(index)
      ? index.filter(
          (entry): entry is Index[number] =>
            Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "number",
        )
      : [];
  } catch {
    return [];
  }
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

/** Keeps the most recently written states within the storage budget, dropping the oldest first. */
export function writeHtmlRenderState(key: string, state: string): void {
  const store = storage();
  if (store === null) {
    memory.set(key, state);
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
    store.setItem(KEY_PREFIX + key, state);
    store.setItem(INDEX_KEY, JSON.stringify(index));
    memory.delete(key);
  } catch {
    memory.set(key, state);
  }
}
