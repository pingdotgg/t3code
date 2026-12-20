import {
  draftStorageKey,
  PROMPT_STASH_STORAGE_KEY,
} from "../components/composer/appsWebDraftImport.ts";

// The server deletes pending uploads after a day, and an in-app recording has no original file
// to attach again, so its bytes stay here (too large for the localStorage drafts) until
// no draft or stashed prompt names it. apps/web keeps its own, under its own drafts.
const DATABASE_NAME = "t3code.effect:voice-recordings";
const STORE_NAME = "recordings";
// Another tab may have saved a recording its draft has not persisted yet.
const PRUNE_MIN_AGE_MS = 60 * 60 * 1000;
const DRAFT_PREFIX = draftStorageKey("");

interface StoredRecording {
  readonly file: File;
  readonly savedAt: number;
}

let database: Promise<IDBDatabase> | undefined;

function openDatabase() {
  return (database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, 1);
    request.addEventListener("upgradeneeded", () => {
      request.result.createObjectStore(STORE_NAME);
    });
    request.addEventListener("success", () => {
      const db = request.result;
      const forget = () => {
        database = undefined;
        db.close();
      };
      db.addEventListener("close", forget);
      db.addEventListener("versionchange", forget);
      resolve(db);
    });
    request.addEventListener("error", () => {
      database = undefined;
      reject(request.error);
    });
  }));
}

async function withStore<A>(
  mode: IDBTransactionMode,
  use: (store: IDBObjectStore) => IDBRequest<A> | void,
): Promise<A | undefined> {
  const transaction = (await openDatabase()).transaction(STORE_NAME, mode);
  const request = use(transaction.objectStore(STORE_NAME));
  await new Promise<void>((resolve, reject) => {
    transaction.addEventListener("complete", () => resolve());
    transaction.addEventListener("abort", () => reject(transaction.error));
    transaction.addEventListener("error", () => reject(transaction.error));
  });
  return request?.result;
}

/** The saved drafts and stash, as stored: a recording's unique name appears in what names it. */
function savedDraftTexts(): ReadonlyArray<string> | null {
  const texts: Array<string> = [];
  try {
    for (let index = 0; index < window.localStorage.length; index++) {
      const key = window.localStorage.key(index);
      if (key === null || (key !== PROMPT_STASH_STORAGE_KEY && !key.startsWith(DRAFT_PREFIX))) {
        continue;
      }
      const value = window.localStorage.getItem(key);
      if (value !== null) texts.push(value);
    }
  } catch {
    return null;
  }
  return texts;
}

async function pruneRecordings(now: number): Promise<void> {
  const texts = savedDraftTexts();
  // Unreadable storage keeps every recording: pruning one a draft names would lose it.
  if (texts === null) return;
  await withStore("readwrite", (store) => {
    const request = store.openCursor();
    request.addEventListener("success", () => {
      const cursor = request.result;
      if (!cursor) return;
      const entry = cursor.value as StoredRecording;
      const name = JSON.stringify(String(cursor.key));
      if (now - entry.savedAt > PRUNE_MIN_AGE_MS && !texts.some((text) => text.includes(name))) {
        cursor.delete();
      }
      cursor.continue();
    });
  });
}

/** Recording names are unique (`recording-<ms>.wav`), so the name keys the bytes. */
export function saveVoiceRecording(file: File): void {
  if (typeof indexedDB === "undefined") return;
  const now = Date.now();
  const entry: StoredRecording = { file, savedAt: now };
  void withStore("readwrite", (store) => store.put(entry, file.name))
    .then(() => pruneRecordings(now))
    .catch(() => undefined);
}

export async function readVoiceRecording(file: {
  readonly name: string;
  readonly sizeBytes: number;
}): Promise<File | null> {
  if (typeof indexedDB === "undefined") return null;
  try {
    const entry = (await withStore("readonly", (store) => store.get(file.name))) as
      | StoredRecording
      | undefined;
    return entry?.file instanceof File && entry.file.size === file.sizeBytes ? entry.file : null;
  } catch {
    return null;
  }
}

export function forgetVoiceRecording(name: string): void {
  if (typeof indexedDB === "undefined") return;
  void withStore("readwrite", (store) => store.delete(name)).catch(() => undefined);
}
