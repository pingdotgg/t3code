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

const FOLDER_NAMES = ["threads-0", "threads-1"] as const;
// Where every thread was saved before there was a budget. Never written again.
const UNBOUNDED_FOLDER_NAME = "threads";

interface Folders {
  readonly newer: Folder;
  readonly unbounded: boolean;
}

/**
 * Saved threads as files in two folders that take turns, as for images. Only the older folder
 * is ever emptied, so a trim cannot take the copy just saved. While the file `threads-newer`
 * is absent, the folder from before the budget may still hold copies.
 */
export function createThreadFiles(files: ThreadFilesBackend) {
  const folders = new Map<EnvironmentId, Promise<Folders>>();

  const environmentPath = (environmentId: EnvironmentId) => encodeURIComponent(environmentId);
  const folderPath = (environmentId: EnvironmentId, name: string) =>
    `${environmentPath(environmentId)}/${name}`;
  const filePath = (environmentId: EnvironmentId, name: string, threadId: string) =>
    `${folderPath(environmentId, name)}/${encodeURIComponent(threadId)}.json`;
  const markerPath = (environmentId: EnvironmentId) =>
    `${environmentPath(environmentId)}/threads-newer`;
  const other = (folder: Folder): Folder => (folder === 0 ? 1 : 0);

  const foldersOf = (environmentId: EnvironmentId) => {
    let current = folders.get(environmentId);
    if (current === undefined) {
      current = files.readFile(markerPath(environmentId)).then(
        (marker): Folders => ({ newer: marker === "1" ? 1 : 0, unbounded: marker === undefined }),
        (): Folders => ({ newer: 0, unbounded: true }),
      );
      folders.set(environmentId, current);
    }
    return current;
  };
  // Newest first: an older folder may hold the thread as it was before.
  const foldersToRead = ({ newer, unbounded }: Folders) => [
    FOLDER_NAMES[newer],
    FOLDER_NAMES[other(newer)],
    ...(unbounded ? [UNBOUNDED_FOLDER_NAME] : []),
  ];

  return {
    read: async (environmentId: EnvironmentId, threadId: string) => {
      for (const name of foldersToRead(await foldersOf(environmentId))) {
        const contents = await files.readFile(filePath(environmentId, name, threadId));
        if (contents !== undefined) return contents;
      }
      return undefined;
    },
    write: async (environmentId: EnvironmentId, threadId: string, contents: string) =>
      files.writeCompressedFile(
        filePath(environmentId, FOLDER_NAMES[(await foldersOf(environmentId)).newer], threadId),
        contents,
      ),
    remove: async (environmentId: EnvironmentId, threadId: string) => {
      await Promise.all(
        foldersToRead(await foldersOf(environmentId)).map((name) =>
          files.removeFiles(filePath(environmentId, name, threadId)),
        ),
      );
    },
    trim: async (environmentId: EnvironmentId) => {
      const current = foldersOf(environmentId);
      const { newer, unbounded } = await current;
      const size = (name: string) => files.filesSize(folderPath(environmentId, name));
      const full = (await size(FOLDER_NAMES[newer])) > THREAD_CACHE_MAX_BYTES / 2;
      // Copies from before the budget stay until the first turn, unless they alone exceed it.
      const dropUnbounded =
        unbounded && (full || (await size(UNBOUNDED_FOLDER_NAME)) > THREAD_CACHE_MAX_BYTES);
      // An environment cleared meanwhile must not get its folders back.
      if ((!full && !dropUnbounded) || folders.get(environmentId) !== current) return;
      const next = full ? other(newer) : newer;
      if (full) await files.removeFiles(folderPath(environmentId, FOLDER_NAMES[next]));
      if (dropUnbounded) await files.removeFiles(folderPath(environmentId, UNBOUNDED_FOLDER_NAME));
      await files.writeFile(markerPath(environmentId), String(next));
      folders.set(environmentId, Promise.resolve({ newer: next, unbounded: false }));
    },
    clearEnvironment: (environmentId: EnvironmentId) => {
      folders.delete(environmentId);
    },
  };
}
