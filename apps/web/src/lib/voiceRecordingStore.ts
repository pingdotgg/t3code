import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";

import {
  DraftId,
  type DraftThreadState,
  readStoredComposerDrafts,
  useComposerDraftStore,
} from "../composerDraftStore";
import { usePromptStashStore } from "../promptStashStore";
import { readRawAudioChoice, subscribeRawAudioChoice } from "../speech/voiceConsent";

// The server deletes pending uploads after a day, and an in-app recording has no original file
// to attach again, so its bytes stay here (too large for the localStorage drafts) until
// no draft or stashed prompt names it.
const DATABASE_NAME = "t3code:voice-recordings";
const STORE_NAME = "recordings";
// Another tab may have saved a recording its draft has not persisted yet.
const PRUNE_MIN_AGE_MS = 60 * 60 * 1000;

interface StoredRecording {
  readonly file: File;
  readonly savedAt: number;
}

// Browsers write localStorage to disk up to a minute late, so a crash can lose the draft that names
// a recording. This record, kept beside the bytes until they are forgotten, puts it back.
const DRAFT_LINK_PREFIX = "draft:";

interface RecordingDraftLink {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly threadKey: string;
  /** A new thread's draft can be lost along with its content. */
  readonly draftThread: DraftThreadState | undefined;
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

function findDraftLink(name: string): RecordingDraftLink | undefined {
  const { draftsByThreadKey, draftThreadsByThreadKey } = useComposerDraftStore.getState();
  for (const [threadKey, draft] of Object.entries(draftsByThreadKey)) {
    const file = draft.files.find((entry) => entry.name === name);
    if (!file) continue;
    return {
      id: file.id,
      name,
      mimeType: file.mimeType,
      sizeBytes: file.sizeBytes,
      threadKey,
      draftThread: draftThreadsByThreadKey[threadKey],
      savedAt: Date.now(),
    };
  }
  return undefined;
}

/** Puts recordings back into the drafts that held them when the browser died before saving. */
export async function recoverVoiceRecordings(): Promise<void> {
  if (typeof indexedDB === "undefined") return;
  const range = IDBKeyRange.bound(DRAFT_LINK_PREFIX, `${DRAFT_LINK_PREFIX}\uffff`);
  const links = (await withStore("readonly", (store) => store.getAll(range)).catch(
    () => undefined,
  )) as ReadonlyArray<RecordingDraftLink> | undefined;
  if (!links?.length) return;
  const named = referencedRecordingNames();
  for (const link of links) {
    if (!named.has(link.name)) restoreToDraft(link);
  }
}

/** Recordings exist only after raw audio was turned on, so nobody else pays for the read. */
export function startVoiceRecordingRecovery(): void {
  let started = false;
  const recover = () => {
    if (started || readRawAudioChoice() !== true) return;
    started = true;
    void recoverVoiceRecordings();
  };
  recover();
  // A crash can lose the choice as well; choosing it again brings the recordings back.
  subscribeRawAudioChoice(recover);
}

function restoreToDraft({
  id,
  name,
  mimeType,
  sizeBytes,
  threadKey,
  draftThread,
}: RecordingDraftLink) {
  if (draftThread && !useComposerDraftStore.getState().draftThreadsByThreadKey[threadKey]) {
    useComposerDraftStore.setState((state) => ({
      draftThreadsByThreadKey: { ...state.draftThreadsByThreadKey, [threadKey]: draftThread },
    }));
  }
  // Without bytes, like any reloaded draft: the composer reads them when it shows the file.
  useComposerDraftStore
    .getState()
    .addFiles(
      parseScopedThreadKey(threadKey) ?? DraftId.make(threadKey),
      [{ type: "file", id, name, mimeType, sizeBytes, file: null, uploadOnSend: true }],
      { appendReference: true },
    );
}

async function pruneRecordings(now: number): Promise<void> {
  const keep = referencedRecordingNames();
  await withStore("readwrite", (store) => {
    const request = store.openCursor();
    request.addEventListener("success", () => {
      const cursor = request.result;
      if (!cursor) return;
      const entry = cursor.value as StoredRecording | RecordingDraftLink;
      const name = String(cursor.key).replace(DRAFT_LINK_PREFIX, "");
      if (!keep.has(name) && now - entry.savedAt > PRUNE_MIN_AGE_MS) {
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
  const link = findDraftLink(file.name);
  void withStore("readwrite", (store) => {
    store.put(entry, file.name);
    if (link) store.put(link, DRAFT_LINK_PREFIX + file.name);
  })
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

/** Removing a clip or draft can be undone, so the bytes stay, but a reload must not bring it back. */
export function unlinkVoiceRecording(name: string): void {
  if (typeof indexedDB === "undefined") return;
  void withStore("readwrite", (store) => store.delete(DRAFT_LINK_PREFIX + name)).catch(
    () => undefined,
  );
}

/** Links a recording to the draft that holds it again; does nothing for other files. */
export function relinkVoiceRecording(name: string): void {
  const link = findDraftLink(name);
  if (!link || typeof indexedDB === "undefined") return;
  void withStore("readwrite", (store) => {
    const saved = store.getKey(name);
    saved.addEventListener("success", () => {
      if (saved.result !== undefined) store.put(link, DRAFT_LINK_PREFIX + name);
    });
  }).catch(() => undefined);
}

export function forgetVoiceRecording(name: string): void {
  if (typeof indexedDB === "undefined") return;
  void withStore("readwrite", (store) => {
    store.delete(name);
    store.delete(DRAFT_LINK_PREFIX + name);
  }).catch(() => undefined);
}
