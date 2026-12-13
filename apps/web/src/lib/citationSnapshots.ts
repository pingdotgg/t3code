import type { AssistantCitation } from "@t3tools/contracts";
import { randomUUID } from "./utils";

export type CitationRun = {
  text: string;
  mark?: boolean;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
  change?: "ins" | "del";
  color?: string;
  size?: number;
};
// Cell offsets refer to the same bounded text runs as a plain excerpt.
export type CitationTable = {
  start: number;
  end: number;
  rows: {
    start: number;
    end: number;
    header: boolean;
    align: "left" | "center" | "right" | "start";
  }[][];
};
export type CitationSnapshot =
  | { runs: CitationRun[]; tables?: CitationTable[]; viewport?: boolean }
  | { image: string; focusY: number }
  | { table: string[][]; selectedRow: number; selectedColumn: number };

// Selection changes are transient. Only accepted actions get a durable handle.
const staged = new WeakMap<AssistantCitation, CitationSnapshot>();
const recent = new Map<string, CitationSnapshot>();
export function stageSnapshot(citation: AssistantCitation, snapshot: CitationSnapshot) {
  if (
    "image" in snapshot &&
    (!snapshot.image.startsWith("data:image/png;base64,") || snapshot.image.length > 2_097_152)
  )
    return;
  if ("runs" in snapshot && snapshot.runs.reduce((n, r) => n + r.text.length, 0) > 32000) return;
  if ("table" in snapshot && snapshot.table.reduce((n, row) => n + row.join("").length, 0) > 32000)
    return;
  staged.set(citation, snapshot);
}

function key(c: AssistantCitation) {
  const s = c.source;
  return JSON.stringify([
    c.snapshotId,
    c.environmentId,
    c.threadId,
    c.messageId,
    s?.kind,
    s?.path,
    s?.region,
    s?.revision,
    s?.page,
    s?.line,
    c.start,
    c.end,
    c.text,
  ]);
}

function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("t3-citation-previews", 1);
    request.onupgradeneeded = () =>
      request.result.createObjectStore("originals").createIndex("created", "created");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

async function storeOriginal(id: string, snapshot: CitationSnapshot) {
  const db = await database();
  try {
    const store = db.transaction("originals", "readwrite").objectStore("originals");
    store.put({ created: Date.now(), snapshot }, id);
    // Bound local disk usage independently of a thread's lifetime. The citation
    // itself always contains the original quote, even after eviction.
    const count = store.count();
    count.onsuccess = () => {
      let excess = count.result - 500;
      if (excess <= 0) return;
      const oldest = store.index("created").openKeyCursor();
      oldest.onsuccess = () => {
        const cursor = oldest.result;
        if (!cursor) return;
        store.delete(cursor.primaryKey);
        if (--excess > 0) cursor.continue();
      };
    };
  } finally {
    db.close();
  }
}

export function acceptSnapshot(
  citation: AssistantCitation,
  accept: (value: AssistantCitation) => boolean,
) {
  const snapshot = staged.get(citation);
  if (!snapshot) return accept(citation);
  const value = { ...citation, snapshotId: randomUUID() };
  if (!accept(value)) return false;
  const id = key(value);
  recent.set(id, snapshot);
  if (recent.size > 24) recent.delete(recent.keys().next().value!);
  // Private browsing and storage pressure must not block quoting.
  void storeOriginal(id, snapshot).catch(() => undefined);
  return true;
}

export async function readSnapshot(citation: AssistantCitation): Promise<CitationSnapshot | null> {
  if (!citation.snapshotId) return null;
  const id = key(citation);
  const hit = recent.get(id);
  if (hit) return hit;
  const db = await database();
  try {
    return await new Promise<CitationSnapshot | null>((resolve, reject) => {
      const request = db.transaction("originals").objectStore("originals").get(id);
      request.onsuccess = () => resolve(request.result?.snapshot ?? null);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}
