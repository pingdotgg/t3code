import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { imageMimeTypeFromBytes } from "@t3tools/shared/image";

const MAX_FOLDER_BYTES = 64 * 1024 * 1024;

export interface ImageStoreBackend {
  readonly readFile: (path: string) => Promise<ArrayBuffer>;
  readonly writeFile: (path: string, bytes: ArrayBuffer) => Promise<void>;
  readonly removeFiles: (path: string) => Promise<void>;
  readonly filesSize: (path: string) => Promise<number>;
  readonly fileUrl: (path: string) => Promise<string | undefined>;
  readonly fileName: (key: string) => string;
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
  let queue = Promise.resolve();

  const imagesPath = (environmentId: EnvironmentId) =>
    `${encodeURIComponent(environmentId)}/images`;

  const read = async (environmentId: EnvironmentId, name: string) => {
    for (const folder of [0, 1]) {
      const bytes = await files
        .readFile(`${imagesPath(environmentId)}/${folder}/${name}`)
        .catch(() => undefined);
      if (bytes !== undefined && isImage(bytes)) return bytes;
    }
    return undefined;
  };

  const write = async (environmentId: EnvironmentId, name: string, bytes: ArrayBuffer) => {
    const path = imagesPath(environmentId);
    let target = newer.get(environmentId);
    if (target === undefined) {
      const marker = await files.readFile(`${path}/newer`).catch(() => undefined);
      const folder = marker !== undefined && new Uint8Array(marker)[0] === 1 ? 1 : 0;
      target = { folder, bytes: await files.filesSize(`${path}/${folder}`) };
    }
    if (target.bytes + bytes.byteLength > MAX_FOLDER_BYTES) {
      const folder = target.folder === 0 ? 1 : 0;
      await files.removeFiles(`${path}/${folder}`);
      await files.writeFile(`${path}/newer`, new Uint8Array([folder]).buffer);
      target = { folder, bytes: 0 };
    }
    newer.set(environmentId, target);
    await files.writeFile(`${path}/${target.folder}/${name}`, bytes);
    target.bytes += bytes.byteLength;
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
      const stored = await read(environmentId, name);
      if (stored !== undefined) return stored;
      const bytes = await download();
      if (bytes.byteLength <= MAX_FOLDER_BYTES && isImage(bytes)) {
        queue = queue
          .then(() =>
            clears.get(environmentId) === clear && mayStay()
              ? write(environmentId, name, bytes)
              : undefined,
          )
          .catch(() => undefined);
      }
      return bytes;
    },
    /** The stored file of `key`, for native code that reads it. */
    fileUrl: async (environmentId: EnvironmentId, key: string): Promise<string | null> => {
      const name = files.fileName(key);
      for (const folder of [0, 1]) {
        const url = await files
          .fileUrl(`${imagesPath(environmentId)}/${folder}/${name}`)
          .catch(() => undefined);
        if (url !== undefined) return url;
      }
      return null;
    },
    /** Resolves once every write before it is done, so that the files can be deleted. */
    clearEnvironment: (environmentId: EnvironmentId): Promise<void> => {
      clears.set(environmentId, (clears.get(environmentId) ?? 0) + 1);
      queue = queue.then(() => {
        newer.delete(environmentId);
      });
      return queue;
    },
  };
}
