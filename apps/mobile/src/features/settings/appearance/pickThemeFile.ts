import { MAX_THEME_FILE_BYTES } from "@t3tools/client-runtime/theme-editor";
import { getMessages, msg } from "gt-react-native";

import { beginForegroundHandoff } from "../../../lib/foreground-handoff";
import { copyContentWithinLimit, removePickerCacheFiles } from "../../../lib/composerImages";
import { uuidv4 } from "../../../lib/uuid";

/** The chosen file's text, or null when the picker was cancelled. */
export async function pickThemeFile(): Promise<{
  readonly name: string;
  readonly text: string;
} | null> {
  const m = await getMessages();
  const { getDocumentAsync } = await import("expo-document-picker");
  const onAndroid = process.env.EXPO_OS === "android";
  const endHandoff = beginForegroundHandoff();
  let result: Awaited<ReturnType<typeof getDocumentAsync>>;
  try {
    // The cache copy would take a file of any size, before the theme limit applies.
    result = await getDocumentAsync({ multiple: false, copyToCacheDirectory: false });
  } finally {
    endHandoff();
  }
  const file = result.canceled ? undefined : result.assets[0];
  if (file === undefined) return null;
  const { File, Paths } = await import("expo-file-system");
  const copy = onAndroid
    ? new File(Paths.cache, `t3-theme-import-${uuidv4()}`)
    : new File(file.uri);
  try {
    const fits = onAndroid
      ? await copyContentWithinLimit(file.uri, copy.uri, MAX_THEME_FILE_BYTES)
      : copy.size <= MAX_THEME_FILE_BYTES;
    if (!fits) throw new Error(m(msg("This file is too large to be a theme.")));
    return { name: file.name, text: await copy.text() };
  } finally {
    if (!onAndroid) await removePickerCacheFiles([file.uri]);
    else if (copy.exists) copy.delete();
  }
}
