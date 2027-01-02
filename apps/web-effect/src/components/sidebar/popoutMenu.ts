import { threadKey } from "@t3tools/client-runtime/state/entities";
import { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import * as Mount from "effect/ui/Mount";
import * as UiSchema from "effect/ui/UiSchema";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import type * as Cause from "effect/Cause";
import type * as Scope from "effect/Scope";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { popoutWindowOf } from "../../lib/ownerWindow.ts";
import { CustomSnoozeDialog } from "../CustomSnoozeDialog.ts";
import {
  ConfirmDialog,
  GuestShareDialog,
  SidebarContextMenu,
  type SidebarMenuMessages,
  ThreadGroupDialog,
} from "./SidebarOverlays.ts";
import { SidebarMenuItems } from "./sidebarMenus.ts";
import {
  SidebarConfirm,
  SidebarGroupDialog,
  SidebarGuestShare,
  SidebarMenu,
  SidebarMessage,
} from "./sidebarSchema.ts";

// apps/web draws a menu in the window it was opened from, and a dialog in the window the user is
// working in (DialogWindow). The sidebar's menu for a thread asked in a pop-out, such as the side
// chat's parent link, and the dialogs its choices open, are drawn in that window's document; the
// sidebar still owns them, and each choice comes back to it.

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

/**
 * Runs `mount` into a container in `popout`'s document while the stream runs, feeding it `changes`.
 * `closed` is what its window closing, or being gone already, answers: the menu or dialog goes
 * with its window.
 */
const drawInPopout = <Args, Result, R>(
  popout: ScopedThreadRef,
  closed: Result,
  changes: Stream.Stream<Args>,
  mount: (
    container: HTMLElement,
    emit: (result: Result) => void,
  ) => Effect.Effect<{ readonly setProps: (next: Args) => void }, never, R>,
) =>
  Stream.callback((queue: Queue.Queue<Result, Cause.Done>) =>
    Effect.gen(function* () {
      const child = popoutWindowOf(threadKey(popout));
      if (child === undefined || child.closed) {
        Queue.offerUnsafe(queue, closed);
        return;
      }
      const onClosed = () => Queue.offerUnsafe(queue, closed);
      child.addEventListener("pagehide", onClosed);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => child.removeEventListener("pagehide", onClosed)),
      );
      const container = child.document.createElement("div");
      container.className = "contents";
      child.document.body.appendChild(container);
      yield* Effect.addFinalizer(() => Effect.sync(() => container.remove()));
      const root = yield* mount(container, (result) => Queue.offerUnsafe(queue, result));
      yield* Effect.forkScoped(
        Stream.runForEach(changes, (next) => Effect.sync(() => root.setProps(next))),
      );
    }),
  );

/** Draws the menu in its pop-out's document while the element lives. */
export const SidebarPopoutMenu = Mount.makeStream(
  "SidebarPopoutMenu",
  { args: PopoutMenuArgs },
  (_node: HTMLElement, args, changes) =>
    drawInPopout<PopoutMenuArgs, PopoutMenuResult, Scope.Scope>(
      args.popout,
      PopoutMenuResult.Dismissed(),
      changes,
      (container, emit) =>
        BrowserHost.mountEffect(PopoutMenuRoot, args, container, {
          key: "sidebar-popout-menu",
          onEmit: (result: PopoutMenuResult) => emit(result),
        }),
    ),
);

export const PopoutDialogArgs = Schema.Struct({
  /** The popped-out thread whose window draws the dialog. */
  popout: ScopedThreadRef,
  locale: Schema.String,
  confirm: Schema.optional(SidebarConfirm),
  /** The custom snooze dialog, opened at this time on the sidebar's clock. */
  customSnoozeOpenedAt: Schema.optional(Schema.Number),
  guestShare: Schema.optional(SidebarGuestShare),
  /** The group dialog, with the groups it offers and the edited group's member count. */
  group: Schema.optional(
    Schema.Struct({
      dialog: SidebarGroupDialog,
      groups: Schema.Array(ThreadGroup),
      memberCount: Schema.Number,
    }),
  ),
});
export type PopoutDialogArgs = typeof PopoutDialogArgs.Type;

const PopoutDialogRoot = Html.component({
  name: "SidebarPopoutDialogRoot",
  props: PopoutDialogArgs,
  model: Schema.Null,
  message: SidebarMessage,
  events: SidebarMessage,
}).make({
  init: () => null,
  update: ($, message) => $.emit(message),
  view: (h) => {
    const { locale, confirm, customSnoozeOpenedAt, guestShare, group } = h.props;
    const m = messagesFor(locale);
    return I18n(h, {
      key: "i18n",
      props: { locale },
      view: () =>
        h.div.class("contents").children(
          confirm !== undefined && ConfirmDialog(h, m, confirm),
          guestShare !== undefined && GuestShareDialog(h, m, guestShare),
          group !== undefined &&
            ThreadGroupDialog(h, m, group.dialog, group.groups, group.memberCount),
          customSnoozeOpenedAt !== undefined &&
            CustomSnoozeDialog(h, {
              key: "custom-snooze",
              props: { openedAt: customSnoozeOpenedAt },
              onEmit: (event) => {
                switch (event._tag) {
                  case "Snoozed":
                    return SidebarMessage.PickedCustomSnooze({ snoozedUntil: event.snoozedUntil });
                  case "Cancelled":
                    return SidebarMessage.CancelledDialog();
                  case "RequestedSnoozeOptions":
                    return SidebarMessage.PressedSnoozeOptions();
                }
              },
            }),
        ),
    });
  },
});

/**
 * Draws the sidebar's dialog in its pop-out's document while the element lives; each answer comes
 * back as the sidebar's message. Its window closing cancels it, as apps/web's DialogWindow.
 */
export const SidebarPopoutDialog = Mount.makeStream(
  "SidebarPopoutDialog",
  { args: PopoutDialogArgs },
  (_node: HTMLElement, args, changes) =>
    drawInPopout(
      args.popout,
      SidebarMessage.CancelledDialog() as SidebarMessage,
      changes,
      (container, emit) =>
        BrowserHost.mountEffect(PopoutDialogRoot, args, container, {
          key: "sidebar-popout-dialog",
          onEmit: (message: SidebarMessage) => emit(message),
        }),
    ),
);
