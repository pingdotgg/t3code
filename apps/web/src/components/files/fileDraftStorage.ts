import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Schema from "effect/Schema";

const KEY_PREFIX = "t3code:unsaved-file:v1:";

const StoredFileDraft = Schema.Struct({
  environmentId: EnvironmentId,
  cwd: Schema.String,
  relativePath: Schema.String,
  contents: Schema.String,
  replaces: Schema.Array(Schema.String),
  changedOnDisk: Schema.Boolean,
});
type StoredFileDraft = typeof StoredFileDraft.Type;
const StoredFileDraftJson = Schema.fromJsonString(StoredFileDraft);
const decodeDraft = Schema.decodeUnknownSync(StoredFileDraftJson);
const encodeDraft = Schema.encodeSync(StoredFileDraftJson);

const storedKeys = (storage: Storage, prefix: string): string[] =>
  Array.from({ length: storage.length }, (_, index) => storage.key(index)).filter(
    (key): key is string => key?.startsWith(prefix) === true,
  );

export function storeFileDraft(storage: Storage, draft: StoredFileDraft): void {
  const { environmentId, cwd, relativePath } = draft;
  try {
    storage.setItem(
      KEY_PREFIX + JSON.stringify([environmentId, cwd, relativePath]),
      encodeDraft(draft),
    );
  } catch (error) {
    console.error("Could not keep an unsaved file.", error);
  }
}

/** Reads the stored drafts and removes them, so a crash cannot bring back text saved since. */
export function takeStoredFileDrafts(storage: Storage): StoredFileDraft[] {
  return storedKeys(storage, KEY_PREFIX).flatMap((key) => {
    try {
      return [decodeDraft(storage.getItem(key))];
    } catch (error) {
      console.error("Could not read an unsaved file.", error);
      return [];
    } finally {
      storage.removeItem(key);
    }
  });
}

const clearListeners = new Set<(environmentId: EnvironmentId) => void>();

/** Lets the page that holds drafts drop them too. This module cannot import it: the connection layer imports this one. */
export function onEnvironmentFileDraftsCleared(
  listener: (environmentId: EnvironmentId) => void,
): void {
  clearListeners.add(listener);
}

/** Forgets the unsaved text of an environment that was removed. */
export function clearEnvironmentFileDrafts(environmentId: EnvironmentId, storage: Storage): void {
  for (const listener of clearListeners) listener(environmentId);
  for (const key of storedKeys(storage, `${KEY_PREFIX}[${JSON.stringify(environmentId)},`)) {
    storage.removeItem(key);
  }
}
