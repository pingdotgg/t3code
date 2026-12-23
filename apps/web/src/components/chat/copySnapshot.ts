import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  encodeComposerContextClipboardHtml,
} from "@t3tools/shared/composerContextClipboard";
import { getMessages, msg } from "gt-react";

import { readMediaPng } from "../media/mediaContent";
import { focusedClipboard } from "../../threadPopoutStore";

export async function copySnapshot(src: string, text: string, fragment: string): Promise<void> {
  const html = encodeComposerContextClipboardHtml(text, fragment);
  const desktop = typeof window === "undefined" ? undefined : window.desktopBridge;
  if (desktop?.writeClipboardRichPng) {
    const png = await readMediaPng(src);
    await desktop.writeClipboardRichPng({
      png: new Uint8Array(await png.arrayBuffer()),
      text,
      html,
    });
    return;
  }
  if (!focusedClipboard()?.write || typeof ClipboardItem === "undefined") {
    throw new Error(
      (await getMessages())(msg("Snapshot copying requires a secure browser connection.")),
    );
  }
  const formats = {
    "image/png": readMediaPng(src),
    "text/plain": new Blob([text], { type: "text/plain" }),
    "text/html": new Blob([html], { type: "text/html" }),
  };
  // Start writing within the click gesture, before the image fetch or decode completes.
  try {
    await focusedClipboard().write([
      new ClipboardItem({
        ...formats,
        [COMPOSER_CONTEXT_CLIPBOARD_MIME]: new Blob([fragment], {
          type: COMPOSER_CONTEXT_CLIPBOARD_MIME,
        }),
      }),
    ]);
  } catch {
    // HTML carries the same snapshot metadata when custom clipboard formats are unsupported.
    await focusedClipboard().write([new ClipboardItem(formats)]);
  }
}
