import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as Schema from "effect/Schema";

import type { OptimisticProjectFile, OptimisticProjectFileTarget } from "./projectCommands.ts";

const KEY_PREFIX = "t3code:unsaved-file:v1:";

/** The part of the browser's `Storage` that drafts need. */
export interface ProjectFileDraftStorage {
  readonly length: number;
  readonly key: (index: number) => string | null;
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
  readonly removeItem: (key: string) => void;
}

const StoredProjectFileDraft = Schema.Struct({
  environmentId: EnvironmentId,
  cwd: Schema.String,
  relativePath: Schema.String,
  contents: Schema.String,
  replaces: Schema.Array(Schema.String),
  changedOnDisk: Schema.Boolean,
});
export type StoredProjectFileDraft = typeof StoredProjectFileDraft.Type;
const StoredProjectFileDraftJson = Schema.fromJsonString(StoredProjectFileDraft);
const decodeDraft = Schema.decodeUnknownSync(StoredProjectFileDraftJson);
const encodeDraft = Schema.encodeSync(StoredProjectFileDraftJson);

export type UnsavedProjectFile = OptimisticProjectFile & { readonly saved: false };

/** Whether a draft's text is not on disk, going by the finished saves. */
export function isProjectFileDraftUnsaved(file: UnsavedProjectFile): boolean {
  if (file.changedOnDisk || !file.replaces?.length) return true;
  // An edit taken back leaves the text the file already holds.
  const revision = fileContentRevision(file.data.contents);
  return file.replaces.some((replaced) => replaced !== revision);
}

/**
 * What to keep of a draft when its page closes, or null when the file already holds the text.
 * `olderDraftBeingWritten` is the text a running save sends that the draft has since replaced.
 */
export function projectFileDraftToStore(
  target: OptimisticProjectFileTarget,
  file: UnsavedProjectFile,
  olderDraftBeingWritten: string | null,
): StoredProjectFileDraft | null {
  // An edit taken back still has to replace the older text once that save lands.
  if (olderDraftBeingWritten === null && !isProjectFileDraftUnsaved(file)) return null;
  const { contents } = file.data;
  // Saves sent before closing may still arrive, and are not somebody else's change.
  const sent = olderDraftBeingWritten === null ? [contents] : [olderDraftBeingWritten, contents];
  return {
    ...target,
    contents,
    replaces: [...new Set([...(file.replaces ?? []), ...sent.map(fileContentRevision)])],
    // With `replaces` null the person has answered. The next save asks again if theirs did not land.
    changedOnDisk: file.changedOnDisk && file.replaces !== null,
  };
}

const storedKeys = (storage: ProjectFileDraftStorage, prefix: string): string[] =>
  Array.from({ length: storage.length }, (_, index) => storage.key(index)).filter(
    (key): key is string => key?.startsWith(prefix) === true,
  );

export function storeProjectFileDraft(
  storage: ProjectFileDraftStorage,
  draft: StoredProjectFileDraft,
  onError: (error: unknown) => void,
): void {
  const { environmentId, cwd, relativePath } = draft;
  try {
    storage.setItem(
      KEY_PREFIX + JSON.stringify([environmentId, cwd, relativePath]),
      encodeDraft(draft),
    );
  } catch (error) {
    onError(error);
  }
}

/** Reads the stored drafts and removes them, so a crash cannot bring back text saved since. */
export function takeStoredProjectFileDrafts(
  storage: ProjectFileDraftStorage,
  onError: (error: unknown) => void,
): StoredProjectFileDraft[] {
  return storedKeys(storage, KEY_PREFIX).flatMap((key) => {
    try {
      return [decodeDraft(storage.getItem(key))];
    } catch (error) {
      onError(error);
      return [];
    } finally {
      storage.removeItem(key);
    }
  });
}

export function clearStoredProjectFileDrafts(
  storage: ProjectFileDraftStorage,
  environmentId: EnvironmentId,
): void {
  for (const key of storedKeys(storage, `${KEY_PREFIX}[${JSON.stringify(environmentId)},`)) {
    storage.removeItem(key);
  }
}
