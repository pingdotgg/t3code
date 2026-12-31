import { MAX_THEME_FILE_BYTES } from "@t3tools/client-runtime/theme-editor";
import { getMessages, msg } from "gt-react-native";
import { Platform } from "react-native";

import { beginForegroundHandoff } from "../../../lib/foreground-handoff";
import { removePickerCacheFiles } from "../../../lib/composerImages";
import { uuidv4 } from "../../../lib/uuid";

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
    // Read the provider URI directly so Android does not copy an oversized selection in full.
    result = await getDocumentAsync({ multiple: false, copyToCacheDirectory: false });
  } finally {
    endHandoff();
  }
  const file = result.canceled ? undefined : result.assets[0];
  if (file === undefined) return null;
  try {
    const { File, FileMode, Paths } = await import("expo-file-system");
    let bytes: Uint8Array;
    if (Platform.OS === "android" && file.uri.startsWith("content:")) {
      const { requireNativeModule } = await import("expo");
      const copy = new File(Paths.cache, `t3-theme-import-${uuidv4()}`);
      try {
        const fits = await requireNativeModule<{
          copyContentWithinLimit(uri: string, target: string, maxBytes: number): Promise<boolean>;
        }>("T3NativeControls").copyContentWithinLimit(file.uri, copy.uri, MAX_THEME_FILE_BYTES);
        if (!fits) {
          throw new Error(m(msg("This file is too large to be a theme.")));
        }
        bytes = await copy.bytes();
      } finally {
        if (copy.exists) copy.delete();
      }
    } else {
      const reader = new File(file.uri).open(FileMode.ReadOnly);
      try {
        bytes = await reader.readBytes(MAX_THEME_FILE_BYTES + 1);
        if (bytes.byteLength > MAX_THEME_FILE_BYTES) {
          throw new Error(m(msg("This file is too large to be a theme.")));
        }
      } finally {
        reader.close();
      }
    }
    return { name: file.name, text: new TextDecoder().decode(bytes) };
  } finally {
    await removePickerCacheFiles([file.uri]);
  }
}
