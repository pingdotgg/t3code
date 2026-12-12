import type { ContextMenuItem } from "@t3tools/contracts";
import { Menu, MessageChannelMain, type BrowserWindow, type MenuItem } from "electron";

import { ALT_MENU_CHANNEL } from "../ipc/channels.ts";

const PAGE_ACK_TIMEOUT_MS = 300;

function toContextMenuItems(menu: Menu, commands: Map<string, MenuItem>): ContextMenuItem[] {
  const items: ContextMenuItem[] = [];
  let separatorBefore = false;
  for (const item of menu.items) {
    if (!item.visible) continue;
    if (item.type === "separator") {
      separatorBefore = true;
      continue;
    }
    const id = String(item.commandId);
    if (item.enabled && !item.submenu) commands.set(id, item);
    const shortcut = item.accelerator?.replace(/CommandOrControl|CmdOrCtrl/, "Ctrl");
    items.push({
      id,
      label: item.label.replaceAll("&&", "&"),
      disabled: !item.enabled,
      separatorBefore,
      ...(shortcut ? { detail: shortcut } : {}),
      ...(item.type === "checkbox" || item.type === "radio" ? { checked: item.checked } : {}),
      ...(item.submenu ? { children: toContextMenuItems(item.submenu, commands) } : {}),
    });
    separatorBefore = false;
  }
  return items;
}

/**
 * Offers the application menu to the app page, which draws it in the app's theme. The native
 * popup stays the way back to the bundled frontend, so it opens whenever the page cannot draw
 * one: the tap came from an embedded Browser page, or the app page lacks keyboard focus, has
 * crashed, or does not answer in time (hung, or a frontend that predates this channel).
 */
export function openAltMenu(
  window: BrowserWindow,
  inAppPage: boolean,
  y: number,
  after: (ms: number, run: () => void) => () => void,
) {
  const menu = Menu.getApplicationMenu();
  if (!menu || window.isDestroyed()) return;
  const contents = window.webContents;
  const popupNative = () => menu.popup({ window, x: 0, y });
  // The app page reports focus while an embedded Browser page holds the keyboard, so the tap's
  // source decides: a menu drawn by the app page would pull focus and Edit commands out of the guest.
  if (!inAppPage || !contents.isFocused() || contents.isCrashed()) {
    popupNative();
    return;
  }

  const { port1, port2 } = new MessageChannelMain();
  // Closing the port on expiry drops a late answer, so a page that recovers opens no second menu.
  const cancelDeadline = after(PAGE_ACK_TIMEOUT_MS, () => {
    port1.close();
    if (!window.isDestroyed() && window.isFocused()) popupNative();
  });
  port1.once("message", () => {
    cancelDeadline();
    if (window.isDestroyed() || !window.isFocused()) {
      port1.close();
      return;
    }
    const commands = new Map<string, MenuItem>();
    port1.once("message", ({ data }) => {
      port1.close();
      if (window.isDestroyed() || !window.isFocused() || typeof data !== "string") return;
      const item = commands.get(data);
      // A rebuilt menu (locale, frontend or update change) retires the items the page was shown.
      if (item?.enabled && item.visible && Menu.getApplicationMenu() === menu) {
        item.click({}, window, contents);
      }
    });
    port1.postMessage({
      items: toContextMenuItems(menu, commands),
      // Popup coordinates are window DIPs; the page positions in CSS pixels.
      y: y / contents.getZoomFactor(),
    });
  });
  port1.start();
  contents.postMessage(ALT_MENU_CHANNEL, null, [port2]);
}
