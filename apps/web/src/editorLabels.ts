import { EDITORS, type EditorId, type ExternalEditorDescriptor } from "@t3tools/contracts";

import { getLocalFileManagerName } from "~/lib/utils";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "./i18n/messages";

const editorLabels = new Map<EditorId, string>(EDITORS.map((editor) => [editor.id, editor.label]));

const resolveEditorLabel = (
  editorId: EditorId,
  editors: ReadonlyArray<ExternalEditorDescriptor>,
): string | undefined =>
  editors.find((editor) => editor.id === editorId)?.label ?? editorLabels.get(editorId);

export function editorLabelForPlatform(
  editorId: EditorId,
  platform: string,
  resolve: MessageResolver = mSource,
  editors: ReadonlyArray<ExternalEditorDescriptor> = EDITORS,
): string {
  if (editorId === "file-manager") {
    return getLocalFileManagerName(platform, resolve);
  }

  return (
    resolveEditorLabel(editorId, editors) ??
    resolve(msg({ context: "noun, a code editor app" })`Editor`)
  );
}

export function openInEditorMenuLabel(
  editorId: EditorId | null,
  resolve: MessageResolver = mSource,
  editors: ReadonlyArray<ExternalEditorDescriptor> = EDITORS,
): string {
  return editorId === null || editorId === "file-manager"
    ? resolve(msg("Open in editor"))
    : resolve(
        msg`Open in ${{
          editor:
            resolveEditorLabel(editorId, editors) ??
            resolve(msg({ context: "noun, a code editor app" })`Editor`),
        }}`,
      );
}
