export const COMPOSER_ATTACHMENT_DIRECTORY = "t3-composer-attachments";

const UUID_PATTERN = "[a-f\\d]{8}-[a-f\\d]{4}-[a-f\\d]{4}-[a-f\\d]{4}-[a-f\\d]{12}";
const GENERATED_FILE_NAME = new RegExp(`^${UUID_PATTERN}-`, "i");
const DOCUMENT_PICKER_DIRECTORY = "DocumentPicker";
// Expo stages picks as `<uuid>.<ext>`, or `<uuid>.` without an extension, on iOS and Android.
const DOCUMENT_PICKER_FILE_NAME = new RegExp(`^${UUID_PATTERN}\\.[^/]*$`, "i");
const IMAGE_PICKER_DIRECTORY = "ImagePicker";
const IMAGE_PICKER_FILE_NAME = new RegExp(`^${UUID_PATTERN}(?:\\.[^/.]*)?$`, "i");
const IMAGE_MANIPULATOR_DIRECTORY = "ImageManipulator";
const IMAGE_MANIPULATOR_FILE_NAME = new RegExp(`^${UUID_PATTERN}\\.[a-z\\d]+$`, "i");
const IOS_DOCUMENTS_PATH = new RegExp(
  `^(.*/Containers/Data/Application/)${UUID_PATTERN}/Documents$`,
  "i",
);
const retainedFiles = new Map<string, number>();

function fileUriPath(uri: string): string | null {
  try {
    const url = new URL(uri);
    if (url.protocol !== "file:" || url.hostname || url.search || url.hash) {
      return null;
    }
    const path = decodeURIComponent(url.pathname);
    if (path.includes("\\") || path.includes("\0") || path.split("/").includes("..")) {
      return null;
    }
    return path.startsWith("/private/var/") ? path.slice("/private".length) : path;
  } catch {
    return null;
  }
}

function ownedFileLocation(uri: string) {
  const path = fileUriPath(uri);
  if (path === null) {
    return null;
  }
  const separator = `/${COMPOSER_ATTACHMENT_DIRECTORY}/`;
  const index = path.lastIndexOf(separator);
  const name = index < 0 ? "" : path.slice(index + separator.length);
  if (!name || name === "." || name.includes("/")) {
    return null;
  }
  return { documentPath: path.slice(0, index), name };
}

export function composerAttachmentFileReferenceKey(uri: string): string {
  const location = ownedFileLocation(uri);
  if (!location) {
    return uri;
  }
  const containerPrefix = GENERATED_FILE_NAME.test(location.name)
    ? IOS_DOCUMENTS_PATH.exec(location.documentPath)?.[1]
    : undefined;
  const documentPath = containerPrefix
    ? `${containerPrefix}<app>/Documents`
    : location.documentPath;
  return `file://${documentPath}/${COMPOSER_ATTACHMENT_DIRECTORY}/${encodeURIComponent(location.name)}`;
}

export function retainComposerAttachmentFile(uri: string, onLastRelease: () => void): () => void {
  const key = composerAttachmentFileReferenceKey(uri);
  retainedFiles.set(key, (retainedFiles.get(key) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    const remaining = (retainedFiles.get(key) ?? 1) - 1;
    if (remaining > 0) {
      retainedFiles.set(key, remaining);
      return;
    }
    retainedFiles.delete(key);
    onLastRelease();
  };
}

export function isComposerAttachmentFileRetained(uri: string): boolean {
  return retainedFiles.has(composerAttachmentFileReferenceKey(uri));
}

/** iOS updates can change the Documents container UUID. Bypass source URIs from pickers or other apps. */
export function resolveOwnedComposerAttachmentFileUri(
  uri: string,
  documentDirectoryUri: string,
): string | null {
  const location = ownedFileLocation(uri);
  const documentPath = fileUriPath(documentDirectoryUri)?.replace(/\/+$/, "");
  if (!location || !documentPath) {
    return null;
  }
  if (location.documentPath !== documentPath) {
    const currentContainerPrefix = IOS_DOCUMENTS_PATH.exec(documentPath)?.[1];
    if (
      !currentContainerPrefix ||
      currentContainerPrefix !== IOS_DOCUMENTS_PATH.exec(location.documentPath)?.[1] ||
      !GENERATED_FILE_NAME.test(location.name)
    ) {
      return null;
    }
  }
  const resolved = new URL(documentDirectoryUri);
  resolved.pathname = `${resolved.pathname.replace(/\/+$/, "")}/${COMPOSER_ATTACHMENT_DIRECTORY}/${encodeURIComponent(location.name)}`;
  return resolved.href;
}

function isCacheSubdirectoryFile(
  uri: string,
  cacheDirectoryUri: string,
  directory: string,
  fileNamePattern: RegExp,
): boolean {
  const path = fileUriPath(uri)?.replace(/^\/data\/user\/0\//, "/data/data/");
  const cachePath = fileUriPath(cacheDirectoryUri)
    ?.replace(/^\/data\/user\/0\//, "/data/data/")
    .replace(/\/+$/, "");
  if (!path || !cachePath) {
    return false;
  }
  const prefix = `${cachePath}/${directory}/`;
  return path.startsWith(prefix) && fileNamePattern.test(path.slice(prefix.length));
}

/** Only copies expo-document-picker staged in our cache are ours to delete; picks can be external files. */
export function isDocumentPickerCacheFile(uri: string, cacheDirectoryUri: string): boolean {
  return isCacheSubdirectoryFile(
    uri,
    cacheDirectoryUri,
    DOCUMENT_PICKER_DIRECTORY,
    DOCUMENT_PICKER_FILE_NAME,
  );
}

/** Only copies expo-image-picker staged in our cache are ours to delete; picks can reference user media. */
export function isImagePickerCacheFile(uri: string, cacheDirectoryUri: string): boolean {
  return isCacheSubdirectoryFile(
    uri,
    cacheDirectoryUri,
    IMAGE_PICKER_DIRECTORY,
    IMAGE_PICKER_FILE_NAME,
  );
}

/** Only temporary renders expo-image-manipulator wrote to our cache are ours to delete. */
export function isImageManipulatorCacheFile(uri: string, cacheDirectoryUri: string): boolean {
  return isCacheSubdirectoryFile(
    uri,
    cacheDirectoryUri,
    IMAGE_MANIPULATOR_DIRECTORY,
    IMAGE_MANIPULATOR_FILE_NAME,
  );
}

async function removeCacheFiles(
  uris: ReadonlyArray<string>,
  isOwnedCacheFile: (uri: string, cacheDirectoryUri: string) => boolean,
  warningLabel: string,
): Promise<void> {
  const uniqueUris = [...new Set(uris)];
  if (uniqueUris.length === 0) {
    return;
  }
  try {
    const { File, Paths } = await import("expo-file-system");
    const cacheUri = Paths.cache?.uri;
    if (!cacheUri) {
      return;
    }
    for (const uri of uniqueUris) {
      if (!isOwnedCacheFile(uri, cacheUri)) {
        continue;
      }
      try {
        const file = new File(uri);
        if (file.exists) {
          file.delete();
        }
      } catch (error) {
        console.warn(`[composer-attachments] could not remove ${warningLabel}`, error);
      }
    }
  } catch (error) {
    console.warn(`[composer-attachments] could not access cache for ${warningLabel}`, error);
  }
}

/** Deletes the cache copies `getDocumentAsync({ copyToCacheDirectory: true })` made once they are consumed. */
export async function removeDocumentPickerCacheFiles(uris: ReadonlyArray<string>): Promise<void> {
  await removeCacheFiles(uris, isDocumentPickerCacheFile, "picker cache copy");
}

/** Deletes the cache copies `launchImageLibraryAsync` made once they are consumed or refused. */
export async function removeImagePickerCacheFiles(uris: ReadonlyArray<string>): Promise<void> {
  await removeCacheFiles(uris, isImagePickerCacheFile, "image picker cache copy");
}

/** Deletes temporary `expo-image-manipulator` renders once they are consumed or discarded. */
export async function removeImageManipulatorCacheFiles(uris: ReadonlyArray<string>): Promise<void> {
  await removeCacheFiles(uris, isImageManipulatorCacheFile, "image manipulator cache copy");
}
