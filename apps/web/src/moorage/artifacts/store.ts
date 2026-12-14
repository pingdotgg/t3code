/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { filePreviewKind } from "@t3tools/shared/filePreview";
import { useSyncExternalStore } from "react";

import { toastManager } from "~/components/ui/toast";
import { dropAllFiles, dropFile, keepFile } from "./files";
import { ARTIFACTS, type Artifact, type ArtifactFile, type Kind, type NoteNode } from "./sample";

/** Prototype stand-in for Moorage Next keeping artifacts itself: all of it stays in this browser. */
const KEY = "moorage:artifacts:v1";
const LARGEST_FILE = 50 * 1024 * 1024;

type Added = Omit<Artifact, "size" | "age"> & { readonly createdAt: number };
type Changes = Partial<
  Pick<Artifact, "title" | "running" | "words" | "note" | "file" | "facts" | "kind">
>;
interface Kept {
  readonly added: ReadonlyArray<Added>;
  readonly changed: Readonly<Record<number, Changes>>;
  readonly removed: ReadonlyArray<number>;
  /** A number is never used twice, so the number of a removed artifact stays gone. */
  readonly next: number;
}

const NOTHING_KEPT: Kept = { added: [], changed: {}, removed: [], next: ARTIFACTS[0]!.number + 1 };

function load(): Kept {
  try {
    const saved = globalThis.localStorage?.getItem(KEY);
    if (saved) return JSON.parse(saved) as Kept;
  } catch {
    // A broken copy starts again from the examples.
  }
  return NOTHING_KEPT;
}

const wordsIn = (node: NoteNode): string =>
  node.text ?? (node.content ?? []).map(wordsIn).join(node.type === "paragraph" ? "" : " ");

function noteSize(note: NoteNode) {
  const count = wordsIn(note).split(/\s+/).filter(Boolean).length;
  return `${count} ${count === 1 ? "word" : "words"}`;
}

function ageOf(createdAt: number) {
  const minutes = Math.floor((Date.now() - createdAt) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  return minutes < 24 * 60 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`;
}

const sizeOf = ({ note, file }: Pick<Artifact, "note" | "file">) =>
  note ? noteSize(note) : file ? formatAttachmentSize(file.bytes, undefined, undefined) : "";

function shownOf({ added, changed, removed }: Kept): ReadonlyArray<Artifact> {
  const examples = ARTIFACTS.filter((entry) => !removed.includes(entry.number)).map((entry) => {
    const changes = changed[entry.number];
    if (!changes) return entry;
    const next = { ...entry, ...changes };
    return changes.note || changes.file ? { ...next, size: sizeOf(next) } : next;
  });
  const own = added.map(({ createdAt, ...entry }) => ({
    ...entry,
    size: sizeOf(entry),
    age: ageOf(createdAt),
  }));
  return [...own, ...examples].toSorted((a, b) => b.number - a.number);
}

let kept = load();
let shown = shownOf(kept);
const listeners = new Set<() => void>();

function publish(next: Kept) {
  kept = next;
  shown = shownOf(next);
  for (const listener of listeners) listener();
}

function commit(next: Kept) {
  publish(next);
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(next));
  } catch {
    toastManager.add({
      type: "error",
      title: "This browser has no room left",
      description: "The last change is gone after a reload. Remove something first.",
    });
  }
}

// Another tab of the app changed the same list.
globalThis.window?.addEventListener("storage", (event) => {
  if (event.key === KEY) publish(load());
});

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Every artifact as it is now, the newest first. */
export const useArtifacts = (): ReadonlyArray<Artifact> =>
  useSyncExternalStore(
    subscribe,
    () => shown,
    () => shown,
  );

export const readArtifacts = (): ReadonlyArray<Artifact> => shown;

export const useArtifact = (number: number): Artifact | undefined =>
  useArtifacts().find((entry) => entry.number === number);

/** Whether this browser holds anything other than the examples as they were. */
export const useChangedExamples = () =>
  useSyncExternalStore(
    subscribe,
    () => kept !== NOTHING_KEPT,
    () => false,
  );

function add(entry: Omit<Added, "number" | "createdAt" | "by">): number {
  const number = kept.next;
  commit({
    ...kept,
    added: [{ ...entry, number, by: "You", createdAt: Date.now() }, ...kept.added],
    next: number + 1,
  });
  return number;
}

export function changeArtifact(number: number, changes: Changes) {
  const own = kept.added.some((entry) => entry.number === number);
  commit(
    own
      ? {
          ...kept,
          added: kept.added.map((entry) =>
            entry.number === number ? { ...entry, ...changes } : entry,
          ),
        }
      : {
          ...kept,
          changed: { ...kept.changed, [number]: { ...kept.changed[number], ...changes } },
        },
  );
}

const notePictures = (node: NoteNode): ReadonlyArray<string> => [
  ...(node.type === "picture" && typeof node.attrs?.key === "string" ? [node.attrs.key] : []),
  ...(node.content ?? []).flatMap(notePictures),
];

export function removeArtifact(artifact: Artifact) {
  const { number } = artifact;
  const changed = Object.fromEntries(
    Object.entries(kept.changed).filter(([key]) => Number(key) !== number),
  );
  commit({
    ...kept,
    added: kept.added.filter((entry) => entry.number !== number),
    changed,
    removed: ARTIFACTS.some((entry) => entry.number === number)
      ? [...kept.removed, number]
      : kept.removed,
  });
  if (artifact.file) dropFile(artifact.file);
  if (artifact.note)
    for (const key of notePictures(artifact.note))
      dropFile({ name: "", mimeType: "", bytes: 0, key });
}

/** The examples as they were, without anything that was added. */
export function startOver() {
  globalThis.localStorage?.removeItem(KEY);
  publish(NOTHING_KEPT);
  void dropAllFiles().catch(() => undefined);
}

/** Keeps a file, or says why it can't and gives null. */
export async function tryKeepFile(file: File): Promise<ArtifactFile | null> {
  if (file.size > LARGEST_FILE) {
    toastManager.add({
      type: "error",
      title: `${file.name} is too big`,
      description: "This prototype takes files up to 50 MB.",
    });
    return null;
  }
  const result = await keepFile(file).catch(() => null);
  if (result === null)
    toastManager.add({
      type: "error",
      title: `${file.name} was not added`,
      description: "This browser did not let the app keep it.",
    });
  return result;
}

const SHEETS = /\.(csv|tsv|json|jsonl|ndjson|xlsx|ods|sqlite3?|db)$/i;

function kindOf(file: ArtifactFile): Kind {
  if (SHEETS.test(file.name)) return "data";
  switch (filePreviewKind(file)) {
    case "image":
      return "picture";
    case "video":
    case "audio":
      return "video";
    case "html":
      return "page";
    default:
      return "document";
  }
}

/** Adds files to the list and gives the numbers they got. */
export async function addFiles(
  given: ReadonlyArray<File>,
  project: string,
): Promise<ReadonlyArray<number>> {
  const numbers: number[] = [];
  for (const entry of given) {
    const file = await tryKeepFile(entry);
    if (file) numbers.push(add({ kind: kindOf(file), title: file.name, project, file }));
  }
  return numbers;
}

export const addNote = (project: string) =>
  add({
    kind: "note",
    title: "New note",
    project,
    note: { type: "doc", content: [{ type: "paragraph" }] },
  });

export const addSnap = (
  snap: Pick<Artifact, "title" | "words" | "facts"> & { readonly file: ArtifactFile },
  project: string,
) => add({ kind: "snap", project, ...snap });
