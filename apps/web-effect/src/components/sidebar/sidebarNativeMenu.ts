import * as Command from "effect/ui/Command";
import { type ContextMenuItem, ContextMenuItemSchema } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { isElectron } from "../../lib/desktop.ts";
import * as DesktopShell from "../../services/desktop/DesktopShell.ts";
import type { SidebarMenuItem } from "./sidebarMenus.ts";
import { SidebarMessage } from "./sidebarSchema.ts";

// The desktop draws its own icons; the sidebar's lucide names mean nothing to it.
export const nativeItem = (item: SidebarMenuItem): ContextMenuItem => ({
  id: item.id,
  label: item.label,
  ...(item.detail === undefined ? {} : { detail: item.detail }),
  ...(item.disabled === undefined ? {} : { disabled: item.disabled }),
  ...(item.destructive === undefined ? {} : { destructive: item.destructive }),
  ...(item.separatorBefore === undefined ? {} : { separatorBefore: item.separatorBefore }),
  ...(item.checked === undefined ? {} : { checked: item.checked }),
  ...(item.children === undefined ? {} : { children: item.children.map(nativeItem) }),
});

/** apps/web's desktop thread and project menus: the OS menu, which answers with a leaf's id. */
export class ShowNativeSidebarMenu extends Command.Service<ShowNativeSidebarMenu>()(
  "t3/ShowNativeSidebarMenu",
  {
    args: { items: Schema.Array(ContextMenuItemSchema), x: Schema.Number, y: Schema.Number },
    success: SidebarMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const shell = yield* DesktopShell.DesktopShell;
      return ({ items, x, y }) =>
        shell
          .showContextMenu(items, { x, y })
          .pipe(Effect.map((menuItemId) => SidebarMessage.PickedNativeMenuItem({ menuItemId })));
    }),
  );
}

/** In the desktop app, the command that shows `items` natively; the in-page menu stays hidden. */
export const nativeSidebarMenu = (
  items: ReadonlyArray<SidebarMenuItem>,
  anchor: { readonly x: number; readonly y: number },
) =>
  isElectron && items.length > 0
    ? [ShowNativeSidebarMenu.make({ items: items.map(nativeItem), x: anchor.x, y: anchor.y })]
    : [];
