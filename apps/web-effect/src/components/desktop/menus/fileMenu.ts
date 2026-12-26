import { type ContextMenuItem } from "@t3tools/contracts/ipc";
import { EDITORS, type EditorId } from "@t3tools/contracts/editor";

const ICONS: Readonly<Record<string, string>> = {
  open: "pencil",
  "reveal-in-folder": "folder-tree",
};

const editorLabel = (id: EditorId) => EDITORS.find((editor) => editor.id === id)?.label ?? id;

/** An in-page file menu as apps/web's native one: its icons, and "Open with" as a submenu. */
export const nativeFileMenuItems = (
  items: ReadonlyArray<{ readonly value: string; readonly label: string }>,
  editors: ReadonlyArray<EditorId>,
): ReadonlyArray<ContextMenuItem> =>
  items.map(({ value, label }) => ({
    id: value,
    label,
    ...(ICONS[value] === undefined ? {} : { icon: ICONS[value] }),
    ...(value === "open-with"
      ? {
          children: editors
            .filter((id) => id !== "file-manager")
            .map((id) => ({ id: `editor:${id}`, label: editorLabel(id) })),
        }
      : {}),
  }));
