import { THREAD_CACHE_MAX_BYTES } from "@t3tools/client-runtime/platform";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

export interface ThreadFilesBackend {
  readonly readFile: (path: string) => Promise<string | undefined>;
  readonly writeFile: (path: string, contents: string) => Promise<void>;
  readonly writeCompressedFile: (path: string, contents: string) => Promise<void>;
  readonly removeFiles: (path: string) => Promise<void>;
  readonly filesSize: (path: string) => Promise<number>;
}

type Folder = 0 | 1;

// `threads` is also where every thread was saved before there was a budget.
const FOLDER_NAMES = ["threads", "threads-1"] as const;

/**
 * Saved threads of each environment as files in its cache folder. Two folders take turns, as
 * for images: saves go to the newer one, and once it holds half the budget the older one is
 * emptied and used next. The file `threads-newer` tells the two apart after an app start.
 */
export function createThreadFiles(files: ThreadFilesBackend) {
  const newer = new Map<EnvironmentId, Promise<Folder>>();

  const folderPath = (environmentId: EnvironmentId, folder: Folder) =>
    `${encodeURIComponent(environmentId)}/${FOLDER_NAMES[folder]}`;
  const filePath = (environmentId: EnvironmentId, folder: Folder, threadId: string) =>
    `${folderPath(environmentId, folder)}/${encodeURIComponent(threadId)}.json`;
  const markerPath = (environmentId: EnvironmentId) =>
    `${encodeURIComponent(environmentId)}/threads-newer`;
  const other = (folder: Folder): Folder => (folder === 0 ? 1 : 0);

  const newerFolder = (environmentId: EnvironmentId) => {
    let folder = newer.get(environmentId);
    if (folder === undefined) {
      folder = files.readFile(markerPath(environmentId)).then(
        (marker): Folder => (marker === "1" ? 1 : 0),
        (): Folder => 0,
      );
      newer.set(environmentId, folder);
    }
    return folder;
  };

  return {
    /** The newer folder's copy wins: the older one may hold the thread as it was before. */
    read: async (environmentId: EnvironmentId, threadId: string) => {
      const folder = await newerFolder(environmentId);
      return (
        (await files.readFile(filePath(environmentId, folder, threadId))) ??
        (await files.readFile(filePath(environmentId, other(folder), threadId)))
      );
    },
    write: async (environmentId: EnvironmentId, threadId: string, contents: string) =>
      files.writeCompressedFile(
        filePath(environmentId, await newerFolder(environmentId), threadId),
        contents,
      ),
    remove: async (environmentId: EnvironmentId, threadId: string) => {
      await Promise.all([
        files.removeFiles(filePath(environmentId, 0, threadId)),
        files.removeFiles(filePath(environmentId, 1, threadId)),
      ]);
    },
    trim: async (environmentId: EnvironmentId) => {
      const current = newerFolder(environmentId);
      const folder = await current;
      const bytes = await files.filesSize(folderPath(environmentId, folder));
      // An environment cleared meanwhile must not get its folder back.
      if (bytes <= THREAD_CACHE_MAX_BYTES / 2 || newer.get(environmentId) !== current) return;
      const next = other(folder);
      await files.removeFiles(folderPath(environmentId, next));
      await files.writeFile(markerPath(environmentId), String(next));
      newer.set(environmentId, Promise.resolve(next));
      // Only the folder from before the budget can hold more than all of it.
      if (bytes > THREAD_CACHE_MAX_BYTES) {
        await files.removeFiles(folderPath(environmentId, folder));
      }
    },
    clearEnvironment: (environmentId: EnvironmentId) => {
      newer.delete(environmentId);
    },
  };
}
