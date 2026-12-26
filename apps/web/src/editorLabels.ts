import { EDITORS, type EditorId } from "@t3tools/contracts/editor";

import { getLocalFileManagerName } from "~/lib/utils";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "./i18n/messages";

const editorLabels = new Map<EditorId, string>(EDITORS.map((editor) => [editor.id, editor.label]));

export function editorLabelForPlatform(
  editorId: EditorId,
  platform: string,
  resolve: MessageResolver = mSource,
  shiftHeld = false,
): string {
  if (editorId === "cursor" && shiftHeld) return "Cursor";
  if (editorId === "file-manager") {
    return getLocalFileManagerName(platform, resolve);
  }

  return editorLabels.get(editorId) ?? resolve(msg({ context: "noun, a code editor app" })`Editor`);
}

export function openInEditorMenuLabel(
  editorId: EditorId | null,
  resolve: MessageResolver = mSource,
): string {
  return editorId === null || editorId === "file-manager"
    ? resolve(msg("Open in editor"))
    : resolve(
        msg`Open in ${{
          editor:
            editorLabels.get(editorId) ??
            resolve(msg({ context: "noun, a code editor app" })`Editor`),
        }}`,
      );
}
