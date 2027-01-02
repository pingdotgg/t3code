import {
  type ComposerFileAttachment,
  DraftId,
  type DraftThreadState,
  readStoredComposerDrafts,
  restoreFailedDraftThread,
  useComposerDraftStore,
} from "../composerDraftStore";
import { usePromptStashStore } from "../promptStashStore";

// The server deletes pending uploads after a day, and an in-app recording has no original file
// to attach again, so its bytes stay here (too large for the localStorage drafts) until
// no draft or stashed prompt names it.
const DATABASE_NAME = "t3code:voice-recordings";
const STORE_NAME = "recordings";
// Another tab may have saved a recording its draft has not persisted yet.
const PRUNE_MIN_AGE_MS = 60 * 60 * 1000;

interface RecordingDraft {
  readonly key: string;
  /** A new chat exists only as a draft, so it has to come back with its recording. */
  readonly session: DraftThreadState | undefined;
  readonly attachment: Omit<ComposerFileAttachment, "file">;
}

interface StoredRecording {
  readonly file: File;
  readonly savedAt: number;
  /** Absent once no draft holds the recording, and on recordings older versions saved. */
  readonly draft?: RecordingDraft | undefined;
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
  // Strict waits for the disk, so a recording also survives the computer losing power.
  const transaction = (await openDatabase()).transaction(STORE_NAME, mode, {
    durability: mode === "readwrite" ? "strict" : "default",
  });
  const request = use(transaction.objectStore(STORE_NAME));
  await new Promise<void>((resolve, reject) => {
    transaction.addEventListener("complete", () => resolve());
    transaction.addEventListener("abort", () => reject(transaction.error));
    transaction.addEventListener("error", () => reject(transaction.error));
  });
  return request?.result;
}

function referencedRecordingNames(): Set<string> {
  const names = new Set<string>();
  for (const draft of Object.values(useComposerDraftStore.getState().draftsByThreadKey)) {
    for (const file of draft.files) names.add(file.name);
  }
  // Other tabs' drafts reach this tab only through storage.
  for (const draft of readStoredComposerDrafts()) {
    for (const file of draft.files ?? []) names.add(file.name);
  }
  for (const entry of usePromptStashStore.getState().entries) {
    for (const file of entry.files ?? []) names.add(file.name);
  }
  return names;
}

async function pruneRecordings(now: number): Promise<void> {
  const keep = referencedRecordingNames();
  await withStore("readwrite", (store) => {
    const request = store.openCursor();
    request.addEventListener("success", () => {
      const cursor = request.result;
      if (!cursor) return;
      const entry = cursor.value as StoredRecording;
      if (!keep.has(String(cursor.key)) && now - entry.savedAt > PRUNE_MIN_AGE_MS) {
        cursor.delete();
      }
      cursor.continue();
    });
  });
}

function findRecordingDraft(name: string): RecordingDraft | undefined {
  const { draftsByThreadKey, sendingDraftsByThreadKey, draftThreadsByThreadKey } =
    useComposerDraftStore.getState();
  for (const [key, draft] of [
    ...Object.entries(draftsByThreadKey),
    ...Object.entries(sendingDraftsByThreadKey),
  ]) {
    const held = draft.files.find((file) => file.name === name);
    if (!held) continue;
    const { file: _bytes, ...attachment } = held;
    return { key, session: draftThreadsByThreadKey[key], attachment };
  }
  return undefined;
}

/** Recording names are unique (`recording-<ms>.wav`), so the name keys the bytes. */
export function saveVoiceRecording(file: File): void {
  if (typeof indexedDB === "undefined") return;
  const now = Date.now();
  const entry: StoredRecording = { file, savedAt: now, draft: findRecordingDraft(file.name) };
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

function updateRecordingDraft(name: string): void {
  const draft = findRecordingDraft(name);
  void withStore("readwrite", (store) => {
    const request = store.get(name);
    request.addEventListener("success", () => {
      const entry = request.result as StoredRecording | undefined;
      if (entry) store.put({ ...entry, draft }, name);
    });
  }).catch(() => undefined);
}

async function recoverRecordings(): Promise<void> {
  const names = await withStore("readonly", (store) => store.getAllKeys());
  for (const name of names ?? []) {
    // Another tab may discard a recording meanwhile, so each one is read right before it is added.
    const entry = (await withStore("readonly", (store) => store.get(name))) as
      | StoredRecording
      | undefined;
    if (!entry?.draft || referencedRecordingNames().has(entry.file.name)) continue;
    const { file, draft } = entry;
    const target = DraftId.make(draft.key);
    const { draftThreadsByThreadKey, addFiles } = useComposerDraftStore.getState();
    if (draft.session && !draftThreadsByThreadKey[draft.key]) {
      restoreFailedDraftThread(target, draft.session, draft.session.threadId);
    }
    addFiles(target, [{ ...draft.attachment, file }], { appendReference: true });
  }
}

/**
 * Browsers write localStorage to disk late, so a crash can lose the draft that names a recording
 * whose bytes are safe here. Each recording therefore also keeps its draft, until it leaves it.
 */
export function startVoiceRecordingRecovery(): void {
  if (typeof indexedDB === "undefined") return;
  useComposerDraftStore.subscribe((state, before) => {
    const { draftThreadsByThreadKey: sessions } = state;
    const changed = new Set<string>();
    for (const part of ["draftsByThreadKey", "sendingDraftsByThreadKey"] as const) {
      const drafts = state[part];
      const draftsBefore = before[part];
      if (drafts === draftsBefore && sessions === before.draftThreadsByThreadKey) continue;
      for (const key of new Set([...Object.keys(draftsBefore), ...Object.keys(drafts)])) {
        const files = drafts[key]?.files;
        const filesBefore = draftsBefore[key]?.files;
        const sameSession = sessions[key] === before.draftThreadsByThreadKey[key];
        if (files === filesBefore && sameSession) continue;
        for (const file of [...(filesBefore ?? []), ...(files ?? [])]) {
          const same = sameSession && filesBefore?.includes(file) && files?.includes(file);
          if (!same && file.name.startsWith("recording-")) changed.add(file.name);
        }
      }
    }
    changed.forEach(updateRecordingDraft);
  });
  void recoverRecordings().catch(() => undefined);
}
