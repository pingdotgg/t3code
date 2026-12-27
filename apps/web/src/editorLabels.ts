import { editorDisplayName } from "@t3tools/client-runtime/contract-labels";
import type { EditorId } from "@t3tools/contracts/editor";

import { getLocalFileManagerName } from "~/lib/utils";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "./i18n/messages";

export { editorDisplayName };

export function editorLabelForPlatform(
  editorId: EditorId,
  platform: string,
  resolve: MessageResolver = mSource,
  shiftHeld = false,
): string {
  if (editorId === "file-manager") {
    return getLocalFileManagerName(platform, resolve);
  }

  return editorDisplayName(editorId, resolve, shiftHeld);
}

export function openInEditorMenuLabel(
  editorId: EditorId | null,
  resolve: MessageResolver = mSource,
): string {
  return editorId === null || editorId === "file-manager"
    ? resolve(msg("Open in editor"))
    : resolve(msg`Open in ${{ editor: editorDisplayName(editorId, resolve) }}`);
}
