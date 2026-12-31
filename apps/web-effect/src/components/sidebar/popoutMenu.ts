import { threadKey } from "@t3tools/client-runtime/state/entities";
import { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import type * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { popoutWindowOf } from "../../lib/ownerWindow.ts";
import { SidebarContextMenu, type SidebarMenuMessages } from "./SidebarOverlays.ts";
import { SidebarMenuItems } from "./sidebarMenus.ts";
import { SidebarMenu } from "./sidebarSchema.ts";

// apps/web draws a menu in the window it was opened from. The sidebar's menu for a thread asked in
// a pop-out, such as the side chat's parent link, is drawn in that window's document; the sidebar
// still owns it, and each choice comes back to it.

export const PopoutMenuArgs = Schema.Struct({
  /** The popped-out thread whose window draws the menu. */
  popout: ScopedThreadRef,
  menu: SidebarMenu,
  items: SidebarMenuItems,
  label: Schema.String,
});
export type PopoutMenuArgs = typeof PopoutMenuArgs.Type;

export const PopoutMenuResult = UiSchema.TaggedEnum({
  /** Closed without a choice, or its window closed. */
  Dismissed: {},
  Picked: { menuItemId: Schema.String },
  OpenedSubmenu: { menuItemId: Schema.String },
  ClosedSubmenu: {},
  PickedSubmenuItem: { menuItemId: Schema.String, menu: SidebarMenu },
});
export type PopoutMenuResult = typeof PopoutMenuResult.Type;

const relayed: SidebarMenuMessages<PopoutMenuResult> = {
  dismissed: () => PopoutMenuResult.Dismissed(),
  picked: (menuItemId) => PopoutMenuResult.Picked({ menuItemId }),
  openedSubmenu: (menuItemId) => PopoutMenuResult.OpenedSubmenu({ menuItemId }),
  closedSubmenu: () => PopoutMenuResult.ClosedSubmenu(),
  pickedSubmenuItem: (menuItemId, menu) => PopoutMenuResult.PickedSubmenuItem({ menuItemId, menu }),
};

const PopoutMenuRoot = Html.component({
  name: "SidebarPopoutMenuRoot",
  props: PopoutMenuArgs,
  model: Schema.Null,
  message: PopoutMenuResult,
  events: PopoutMenuResult,
}).make({
  init: () => null,
  update: ($, result) => $.emit(result),
  view: (h) => {
    const { menu, items, label } = h.props;
    return SidebarContextMenu(h, menu, items, label, relayed);
  },
});

/** Draws the menu in its pop-out's document while the element lives. */
export const SidebarPopoutMenu = Mount.makeStream(
  "SidebarPopoutMenu",
  { args: PopoutMenuArgs },
  (_node: HTMLElement, args, changes) =>
    Stream.callback((queue: Queue.Queue<PopoutMenuResult, Cause.Done>) =>
      Effect.gen(function* () {
        const child = popoutWindowOf(threadKey(args.popout));
        if (child === undefined || child.closed) {
          Queue.offerUnsafe(queue, PopoutMenuResult.Dismissed());
          return;
        }
        // The menu goes with its window.
        const onClosed = () => Queue.offerUnsafe(queue, PopoutMenuResult.Dismissed());
        child.addEventListener("pagehide", onClosed);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => child.removeEventListener("pagehide", onClosed)),
        );
        const container = child.document.createElement("div");
        container.className = "contents";
        child.document.body.appendChild(container);
        yield* Effect.addFinalizer(() => Effect.sync(() => container.remove()));
        const root = yield* BrowserHost.mountEffect(PopoutMenuRoot, args, container, {
          key: "sidebar-popout-menu",
          onEmit: (result: PopoutMenuResult) => Queue.offerUnsafe(queue, result),
        });
        yield* Effect.forkScoped(
          Stream.runForEach(changes, (next) => Effect.sync(() => root.setProps(next))),
        );
      }),
    ),
);
