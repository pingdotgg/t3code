import type { EnvironmentId } from "@t3tools/contracts";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";

const MAX_FOLDER_BYTES = 64 * 1024 * 1024;

export interface ImageStoreBackend {
  readonly readFile: (path: string) => Promise<ArrayBuffer>;
  readonly writeFile: (path: string, bytes: ArrayBuffer) => Promise<void>;
  readonly removeFiles: (path: string) => Promise<void>;
  readonly filesSize: (path: string) => Promise<number>;
  readonly fileName: (key: string) => string;
  /** The file URL of `path`, for a native view to load. Reads nothing. */
  readonly fileUrl: (path: string) => string;
}

/** Not so for the page of a proxy, or a file that lost its content when the phone lost power. */
export const isImage = (bytes: ArrayBuffer) =>
  imageMimeTypeFromBytes(new Uint8Array(bytes)) !== null;

/**
 * Images of each environment as files in its cache folder, so whatever clears that folder deletes
 * them too. Two folders take turns: when an image no longer fits, the older one is emptied and
 * used next. The file `newer` tells the two apart after an app start.
 */
export function createImageStore(files: ImageStoreBackend) {
  const newer = new Map<EnvironmentId, { readonly folder: 0 | 1; bytes: number }>();
  const clears = new Map<EnvironmentId, number>();
  // The path of each file this run has read or written, by key and per folder, so that asking
  // for one reads nothing. A path stays until its folder is emptied or the file is found gone.
  const paths = new Map<EnvironmentId, readonly [Map<string, string>, Map<string, string>]>();
  let queue = Promise.resolve();

  const imagesPath = (environmentId: EnvironmentId) =>
    `${encodeURIComponent(environmentId)}/images`;

  const remember = (environmentId: EnvironmentId, folder: number, key: string, path: string) => {
    let known = paths.get(environmentId);
    if (known === undefined) {
      known = [new Map(), new Map()];
      paths.set(environmentId, known);
    }
    known[folder]?.set(key, path);
  };

  const forget = (environmentId: EnvironmentId, key: string) => {
    for (const known of paths.get(environmentId) ?? []) known.delete(key);
  };

  const read = async (environmentId: EnvironmentId, key: string, name: string) => {
    for (const folder of [0, 1]) {
      const path = `${imagesPath(environmentId)}/${folder}/${name}`;
      const bytes = await files.readFile(path).catch(() => undefined);
      if (bytes !== undefined && isImage(bytes)) {
        remember(environmentId, folder, key, path);
        return bytes;
      }
    }
    forget(environmentId, key);
    return undefined;
  };

  const write = async (
    environmentId: EnvironmentId,
    key: string,
    name: string,
    bytes: ArrayBuffer,
  ) => {
    const path = imagesPath(environmentId);
    let target = newer.get(environmentId);
    if (target === undefined) {
      const marker = await files.readFile(`${path}/newer`).catch(() => undefined);
      const folder = marker !== undefined && new Uint8Array(marker)[0] === 1 ? 1 : 0;
      target = { folder, bytes: await files.filesSize(`${path}/${folder}`) };
    }
    if (target.bytes + bytes.byteLength > MAX_FOLDER_BYTES) {
      const folder = target.folder === 0 ? 1 : 0;
      paths.get(environmentId)?.[folder].clear();
      await files.removeFiles(`${path}/${folder}`);
      await files.writeFile(`${path}/newer`, new Uint8Array([folder]).buffer);
      target = { folder, bytes: 0 };
    }
    newer.set(environmentId, target);
    await files.writeFile(`${path}/${target.folder}/${name}`, bytes);
    target.bytes += bytes.byteLength;
    remember(environmentId, target.folder, key, `${path}/${target.folder}/${name}`);
  };

  return {
    /**
     * The stored file of `key`, or what `download` gets, which is then stored if it `mayStay` and
     * nothing was cleared meanwhile.
     */
    load: async (
      environmentId: EnvironmentId,
      key: string,
      download: () => Promise<ArrayBuffer>,
      mayStay: () => boolean,
    ): Promise<ArrayBuffer> => {
      const clear = clears.get(environmentId);
      const name = files.fileName(key);
      const stored = await read(environmentId, key, name);
      if (stored !== undefined) return stored;
      const bytes = await download();
      if (bytes.byteLength <= MAX_FOLDER_BYTES && isImage(bytes)) {
        queue = queue
          .then(() =>
            clears.get(environmentId) === clear && mayStay()
              ? write(environmentId, key, name, bytes)
              : undefined,
          )
          .catch(() => undefined);
      }
      return bytes;
    },
    /**
     * The stored file of `key` when this run has read or written it, as a URL that a native view
     * loads in place of a download. Answers from memory, so the file may have left the disk since:
     * `isGone` reads the disk for that, and is for after the view has its source.
     */
    storedFile: (
      environmentId: EnvironmentId,
      key: string,
    ): { readonly url: string; readonly isGone: () => Promise<boolean> } | undefined => {
      const known = paths.get(environmentId);
      const path = known?.[0].get(key) ?? known?.[1].get(key);
      if (path === undefined) return undefined;
      return {
        url: files.fileUrl(path),
        isGone: async () => {
          if ((await files.filesSize(path).catch(() => 0)) > 0) return false;
          forget(environmentId, key);
          return true;
        },
      };
    },
    /** Resolves once every write before it is done, so that the files can be deleted. */
    clearEnvironment: (environmentId: EnvironmentId): Promise<void> => {
      clears.set(environmentId, (clears.get(environmentId) ?? 0) + 1);
      paths.delete(environmentId);
      queue = queue.then(() => {
        newer.delete(environmentId);
        // A write that was under way when the clear was asked for has remembered its file.
        paths.delete(environmentId);
      });
      return queue;
    },
  };
}
