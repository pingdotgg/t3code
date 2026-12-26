import * as Command from "effect/ui/Command";
import {
  type ContextMenuItem,
  ContextMenuItemSchema,
  ContextMenuSource,
} from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { isElectron } from "../../../lib/desktop.ts";
import * as DesktopShell from "../../../services/desktop/DesktopShell.ts";

/** The OS context menu, as apps/web's `contextMenu.show` in Electron: the chosen leaf's id, or null. */
export class ShowNativeMenu extends Command.Service<ShowNativeMenu>()("t3/ShowNativeMenu", {
  args: {
    items: Schema.Array(ContextMenuItemSchema),
    x: Schema.Number,
    y: Schema.Number,
    source: Schema.optionalKey(ContextMenuSource),
  },
  success: Schema.NullOr(Schema.String),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const shell = yield* DesktopShell.DesktopShell;
      return ({ items, x, y, source }) => shell.showContextMenu(items, { x, y }, source);
    }),
  );
}

/**
 * In the desktop app, the Command that shows `items` natively and answers with `onPick`; the
 * caller keeps its in-page menu for the web. Empty on the web or with nothing to show.
 */
export const nativeMenu = <M>(
  items: ReadonlyArray<ContextMenuItem>,
  anchor: { readonly x: number; readonly y: number; readonly source?: ContextMenuSource },
  onPick: (itemId: string | null) => M,
) =>
  isElectron && items.length > 0
    ? [
        ShowNativeMenu.make({
          items,
          x: anchor.x,
          y: anchor.y,
          ...(anchor.source === undefined ? {} : { source: anchor.source }),
        }).pipe(Command.map(onPick)),
      ]
    : [];
