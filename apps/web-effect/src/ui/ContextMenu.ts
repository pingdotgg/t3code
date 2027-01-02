import type * as Html from "effect/ui/html/Html";
import { ContextMenu as KitContextMenu } from "effect/ui/kit";

import * as Menu from "./Menu.ts";

// ui-kit's `ContextMenu` opens a `Menu` at the pointer over its `trigger` area. Its parts are a
// menu's, so draw the items with the `Menu` helpers: `Menu.Item(h, contextMenu, ...)`.

export const Root = <Msg, RV = never, RF = never>(
  h: Parameters<typeof KitContextMenu<Msg, RV, RF>>[0],
  options: Parameters<typeof KitContextMenu<Msg, RV, RF>>[1],
) =>
  KitContextMenu<Msg, RV, RF>(h, {
    ...options,
    props: Menu.clearOfWindowControls(options.props),
  });

/** `Menu.Popup` at apps/web's context-menu size: at least 8rem, at most 24rem. */
export const Popup = <M>(
  h: Html.H<M>,
  contextMenu: Parameters<typeof Menu.Popup<M>>[1],
  options: Omit<Menu.PopupOptions, "width"> = {},
) => Menu.Popup(h, contextMenu, { ...options, width: "context" });
