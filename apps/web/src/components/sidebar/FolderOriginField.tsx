import type { EnvironmentThreadFolder } from "@t3tools/client-runtime/state/thread-folders";
import { useGT } from "gt-react";

import { type OriginEditor, OriginEditorField, useOriginEditor } from "../OriginEditor";

export interface FolderOrigin {
  readonly editor: OriginEditor;
  readonly show: boolean;
  /** An address that cannot be saved yet keeps the whole dialog from saving. */
  readonly blocksSave: boolean;
  /** Saves a changed address before the folder; false when that failed and saving should stop. */
  readonly saveFirst: () => Promise<boolean>;
}

/**
 * The GitHub repository of the directory saved on a folder. While the dialog changes that
 * directory the field is hidden: the address belongs to the directory the folder has.
 */
export function useFolderOrigin(
  folder: Pick<EnvironmentThreadFolder, "environmentId" | "workspaceRoot" | "name">,
  typedRoot: string,
): FolderOrigin {
  const editor = useOriginEditor({
    environmentId: folder.environmentId,
    cwd: folder.workspaceRoot,
    name: folder.name,
  });
  const show =
    folder.workspaceRoot !== null && editor.supported && typedRoot.trim() === folder.workspaceRoot;
  return {
    editor,
    show,
    blocksSave: show && (editor.invalid || editor.saving),
    saveFirst: async () => !show || (await editor.save()),
  };
}

export function FolderOriginField({ origin }: { origin: FolderOrigin }) {
  const gt = useGT();
  return origin.show ? (
    <OriginEditorField editor={origin.editor} label={gt("GitHub repository")} />
  ) : null;
}
