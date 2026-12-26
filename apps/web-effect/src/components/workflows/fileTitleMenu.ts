import * as Command from "effect/ui/Command";
import { type ContextMenuItem } from "@t3tools/contracts/ipc";
import { EDITORS, type EditorId, type FileManagerRevealKind } from "@t3tools/contracts/editor";
import { type ServerConfig } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { msg, type M } from "gt-i18n";

import * as WorkflowsApi from "../../services/WorkflowsApi.ts";
import { nativeFileMenuItems } from "../desktop/menus/fileMenu.ts";
import type { RowMenuItem } from "../pullRequest/listShared.ts";

/** apps/web's Workflows file title menu, at the pointer, for the open file in `directory`. */
export const FileTitleMenu = Schema.Struct({
  x: Schema.Number,
  y: Schema.Number,
  directory: Schema.String,
});
export type FileTitleMenu = typeof FileTitleMenu.Type;

/** The definitions folder the open file lives in, which the menu's actions read from. */
export class LoadFileTitleMenu extends Command.Service<LoadFileTitleMenu>()(
  "workflows/LoadFileTitleMenu",
  {
    args: { x: Schema.Number, y: Schema.Number },
    success: Schema.NullOr(FileTitleMenu),
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      WorkflowsApi.WorkflowsApi,
      (api) =>
        ({ x, y }) =>
          api.getDefinitions.pipe(
            Effect.map((files) => ({ x, y, directory: files.directory })),
            Effect.orElseSucceed(() => null),
          ),
    ),
  );
}

const revealKindForOs = (os: string): FileManagerRevealKind =>
  os === "darwin" ? "finder" : os === "windows" ? "file-explorer" : "files";

/**
 * apps/web's useFileContextMenu capabilities: the server's editors, reveal when it can, and on
 * Copy file where the desktop bridge can copy files.
 */
export const fileTitleMenuActions = (
  config: Pick<
    ServerConfig,
    "availableEditors" | "environment" | "shellRevealInFileManager" | "shellRevealInFileManagerKind"
  > | null,
  canCopyFiles: boolean,
) => ({
  copyFile: canCopyFiles,
  editors: config?.availableEditors ?? [],
  revealKind:
    config?.shellRevealInFileManager === true && config.availableEditors.includes("file-manager")
      ? (config.shellRevealInFileManagerKind ?? revealKindForOs(config.environment.platform.os))
      : null,
});

const editorLabel = (id: EditorId) => EDITORS.find((editor) => editor.id === id)?.label ?? id;

/** Copy path and Copy file, then apps/web's file context menu: Open, Reveal, and Open with. */
export function fileTitleMenuItems(
  actions: ReturnType<typeof fileTitleMenuActions>,
  m: M,
): ReadonlyArray<{ readonly value: string; readonly label: string }> {
  const reveal =
    actions.revealKind === "finder"
      ? m(msg("Reveal in Finder"))
      : actions.revealKind === "file-explorer"
        ? m(msg("Reveal in File Explorer"))
        : m(msg("Reveal in Files"));
  return [
    { value: "copy-path", label: m(msg("Copy path")) },
    ...(actions.copyFile ? [{ value: "copy-file", label: m(msg("Copy file")) }] : []),
    ...(actions.editors.includes("file-manager")
      ? [{ value: "open", label: m(msg({ context: "verb, opens a file" })`Open`) }]
      : []),
    ...(actions.revealKind !== null ? [{ value: "reveal-in-folder", label: reveal }] : []),
    ...(actions.editors.some((id) => id !== "file-manager")
      ? [{ value: "open-with", label: m(msg("Open with")) }]
      : []),
  ];
}

/** The desktop's menu, with "Open with" as a submenu of the editors. */
export const nativeFileTitleMenuItems = (
  actions: ReturnType<typeof fileTitleMenuActions>,
  m: M,
): ReadonlyArray<ContextMenuItem> =>
  nativeFileMenuItems(fileTitleMenuItems(actions, m), actions.editors);

/** The in-page menu on the web, which lists the editors in place of the submenu. */
export const pageFileTitleMenuItems = (
  actions: ReturnType<typeof fileTitleMenuActions>,
  m: M,
): ReadonlyArray<RowMenuItem> =>
  fileTitleMenuItems(actions, m).flatMap((item) =>
    item.value === "open-with"
      ? actions.editors
          .filter((id) => id !== "file-manager")
          .map((id, index) => ({
            value: `editor:${id}`,
            label: editorLabel(id),
            ...(index === 0 ? { separatorBefore: true } : {}),
          }))
      : [item],
  );

/** What a picked item does to the open file: copy its path or itself, or open it with an editor. */
export const fileTitleMenuAction = (
  value: string,
  actions: ReturnType<typeof fileTitleMenuActions>,
):
  | { readonly _tag: "copy" }
  | { readonly _tag: "copy-file" }
  | { readonly _tag: "open"; readonly editor: EditorId; readonly reveal: boolean }
  | null => {
  if (value === "copy-path") return { _tag: "copy" };
  if (value === "copy-file" && actions.copyFile) return { _tag: "copy-file" };
  if (value === "open") return { _tag: "open", editor: "file-manager", reveal: false };
  if (value === "reveal-in-folder") return { _tag: "open", editor: "file-manager", reveal: true };
  const editor = actions.editors.find((id) => `editor:${id}` === value);
  return editor === undefined ? null : { _tag: "open", editor, reveal: false };
};
