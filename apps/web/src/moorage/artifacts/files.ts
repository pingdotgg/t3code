import { localFileUrl } from "~/components/files/archiveImageUrl";
import { randomUUID } from "~/lib/utils";
import type { Artifact, ArtifactFile } from "./sample";

const DATABASE = "moorage:artifacts";
const STORE = "files";

let database: Promise<IDBDatabase> | null = null;

function openDatabase() {
  if (database) return database;
  const opening = new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  database = opening;
  opening.catch(() => (database = null));
  return opening;
}

async function inStore<Result>(
  mode: IDBTransactionMode,
  ask: (store: IDBObjectStore) => IDBRequest<Result>,
): Promise<Result> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(STORE, mode);
    const request = ask(transaction.objectStore(STORE));
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error);
  });
}

const fileId = (file: ArtifactFile) => file.key ?? `example:${file.name}`;

// Kept, so that a file is read once and React can wait for it with `use`.
const files = new Map<string, Promise<File | null>>();
const urls = new Map<string, Promise<string | null>>();

async function readFile(file: ArtifactFile): Promise<File | null> {
  const { key } = file;
  const bytes =
    key === undefined
      ? await import("./exampleFiles").then((module) => module.exampleBytes(file.name))
      : ((await inStore<Blob | undefined>("readonly", (store) => store.get(key))) ?? null);
  if (bytes === null) return null;
  const known = bytes instanceof Blob ? bytes.type : "";
  return new File([bytes], file.name, { type: file.mimeType || known });
}

/** The bytes of a file; null when it can't be read. */
export function loadFile(file: ArtifactFile): Promise<File | null> {
  const id = fileId(file);
  const known = files.get(id);
  if (known) return known;
  const loading = readFile(file).catch(() => null);
  files.set(id, loading);
  return loading;
}

/** An address an `<img>` can show the file from. */
export function loadUrl(file: ArtifactFile): Promise<string | null> {
  const id = fileId(file);
  const known = urls.get(id);
  if (known) return known;
  const loading = loadFile(file).then((bytes) =>
    bytes === null ? null : localFileUrl(bytes, file.name).then(({ url }) => url),
  );
  urls.set(id, loading);
  return loading;
}

/** Keeps a file in this browser. It rejects when the browser won't. */
export async function keepFile(file: File): Promise<ArtifactFile> {
  const key = randomUUID();
  await inStore("readwrite", (store) => store.put(file, key));
  return { name: file.name, mimeType: file.type, bytes: file.size, key };
}

export function dropFile({ key }: ArtifactFile) {
  if (key === undefined) return;
  files.delete(key);
  void urls.get(key)?.then((url) => url && URL.revokeObjectURL(url));
  urls.delete(key);
  void inStore("readwrite", (store) => store.delete(key)).catch(() => undefined);
}

export async function dropAllFiles() {
  files.clear();
  urls.clear();
  await inStore("readwrite", (store) => store.clear());
}

/** The pictures in a list, for a viewer that steps through them. */
export const picturesOf = (list: ReadonlyArray<Artifact>) =>
  list.flatMap((entry) =>
    (entry.kind === "picture" || entry.kind === "snap") && entry.file
      ? [{ artifact: entry, file: entry.file }]
      : [],
  );
