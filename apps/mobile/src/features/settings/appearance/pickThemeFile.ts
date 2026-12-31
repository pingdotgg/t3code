import { MAX_THEME_FILE_BYTES } from "@t3tools/client-runtime/theme-editor";
import { getMessages, msg } from "gt-react-native";

import { beginForegroundHandoff } from "../../../lib/foreground-handoff";
import { removePickerCacheFiles } from "../../../lib/composerImages";

/** The chosen file's text, or null when the picker was cancelled. */
export async function pickThemeFile(): Promise<{
  readonly name: string;
  readonly text: string;
} | null> {
  const m = await getMessages();
  const { getDocumentAsync } = await import("expo-document-picker");
  const endHandoff = beginForegroundHandoff();
  let result: Awaited<ReturnType<typeof getDocumentAsync>>;
  try {
    // Read the provider URI directly so an oversized selection is never copied in full.
    result = await getDocumentAsync({ multiple: false, copyToCacheDirectory: false });
  } finally {
    endHandoff();
  }
  const file = result.canceled ? undefined : result.assets[0];
  if (file === undefined) return null;
  try {
    const { File, FileMode } = await import("expo-file-system");
    const reader = new File(file.uri).open(FileMode.ReadOnly);
    try {
      const bytes = await reader.readBytes(MAX_THEME_FILE_BYTES + 1);
      if (bytes.byteLength > MAX_THEME_FILE_BYTES) {
        throw new Error(m(msg("This file is too large to be a theme.")));
      }
      return { name: file.name, text: new TextDecoder().decode(bytes) };
    } finally {
      reader.close();
    }
  } finally {
    await removePickerCacheFiles([file.uri]);
  }
}
