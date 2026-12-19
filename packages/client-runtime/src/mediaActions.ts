import { isWindowsAbsolutePath } from "@t3tools/shared/path";

// The file host can use a different path style from the client.
export function formatFilePathForClipboard(path: string, hostPath = path): string {
  return isWindowsAbsolutePath(hostPath) ? path.replaceAll("/", "\\") : path;
}

export type MediaActionId =
  | "copy-full-path"
  | "copy-relative-path"
  | "copy-url"
  | "open-file"
  | "save"
  | "save-to-library"
  | "copy-image";

/**
 * Android hands a clip to the system in one Binder transaction of at most 1 MiB, with text as
 * UTF-16, so no longer text can arrive. Callers refuse it up front and offer the file instead.
 */
export const ANDROID_CLIPBOARD_MAX_CHARS = 512 * 1024;
