export const COMPOSER_ATTACHMENT_DIRECTORY = "t3-composer-attachments";

const UUID_PATTERN = "[a-f\\d]{8}-[a-f\\d]{4}-[a-f\\d]{4}-[a-f\\d]{4}-[a-f\\d]{12}";
const GENERATED_FILE_NAME = new RegExp(`^${UUID_PATTERN}-`, "i");
// Expo stages picks as `<uuid>.<ext>`, or `<uuid>.` or `<uuid>` without an extension.
const PICKER_CACHE_FILE = new RegExp(
  `^(?:DocumentPicker|ImagePicker)/${UUID_PATTERN}(?:\\.[^/]*)?$`,
  "i",
);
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

/** Only copies Expo's pickers staged in our cache are ours to delete; picks can be external files. */
export function isPickerCacheFile(uri: string, cacheDirectoryUri: string): boolean {
  const path = fileUriPath(uri);
  const cachePath = fileUriPath(cacheDirectoryUri)?.replace(/\/+$/, "");
  if (!path || !cachePath) {
    return false;
  }
  const prefix = `${cachePath}/`;
  return path.startsWith(prefix) && PICKER_CACHE_FILE.test(path.slice(prefix.length));
}

/**
 * Only temporary captures and exports staged inside this app's cache or iOS container `tmp/`
 * directory are safe for `removeTemporaryCapture` to delete.
 */
export function isTemporaryCaptureFile(
  uri: string,
  cacheDirectoryUri: string | undefined,
  documentDirectoryUri?: string | undefined,
): boolean {
  const path = fileUriPath(uri);
  if (!path) {
    return false;
  }
  const cachePath = cacheDirectoryUri ? fileUriPath(cacheDirectoryUri)?.replace(/\/+$/, "") : null;
  if (cachePath) {
    if (path.startsWith(`${cachePath}/`)) {
      return true;
    }
    if (cachePath.endsWith("/Library/Caches")) {
      const tmpRoot = `${cachePath.slice(0, -"/Library/Caches".length)}/tmp`;
      if (path.startsWith(`${tmpRoot}/`)) {
        return true;
      }
    }
  }
  const documentPath = documentDirectoryUri
    ? fileUriPath(documentDirectoryUri)?.replace(/\/+$/, "")
    : null;
  if (documentPath?.endsWith("/Documents")) {
    const tmpRoot = `${documentPath.slice(0, -"/Documents".length)}/tmp`;
    if (path.startsWith(`${tmpRoot}/`)) {
      return true;
    }
  }
  return false;
}
