import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { createElement } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { render } from "../test/render";
import {
  dismissContextMenu,
  isContextMenuOpen,
  showContextMenuFallback,
} from "./contextMenuFallback";
import { createLocalApi } from "./localApi";

const items = [
  { id: "heading", label: "Thread actions", header: true },
  { id: "disabled", label: "Unavailable", disabled: true },
  { id: "rename", label: "Rename" },
  { id: "pin", label: "Pinned", checked: true, separatorBefore: true },
  {
    id: "copy",
    label: "Copy",
    children: [
      { id: "copy-unavailable", label: "Unavailable copy", disabled: true },
      { id: "path", label: "Path" },
      { id: "branch", label: "Branch" },
    ],
  },
];

function setup() {
  const origin = document.createElement("button");
  origin.textContent = "Selected thread";
  document.body.append(origin);
  origin.focus();
  return {
    origin,
    [Symbol.dispose]() {
      dismissContextMenu();
      origin.remove();
    },
  };
}

function press(key: string, shiftKey = false) {
  const event = new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true });
  document.activeElement!.dispatchEvent(event);
  return event;
}

const label = () => document.activeElement?.textContent;

it("starts a keyboard-opened menu on its first action and wraps through enabled actions", () => {
  using _fixture = setup();
  void showContextMenuFallback(items);
  expect(label()).toBe("Rename");
  press("ArrowUp");
  expect(label()).toBe("Copy");
  press("ArrowDown");
  expect(label()).toBe("Rename");
  press("End");
  expect(label()).toBe("Copy");
  press("Home");
  expect(label()).toBe("Rename");
});

it("opens and cancels one submenu level at a time, then returns to the thread", async () => {
  using fixture = setup();
  const result = showContextMenuFallback(items);
  press("End");
  const parent = document.activeElement;
  press("ArrowRight");
  expect(label()).toBe("Path");
  press("ArrowLeft");
  expect(document.activeElement).toBe(parent);
  press("Enter");
  expect(label()).toBe("Path");
  press("Escape");
  expect(document.activeElement).toBe(parent);
  expect(isContextMenuOpen()).toBe(true);
  press("Escape");
  expect(document.activeElement).toBe(fixture.origin);
  await expect(result).resolves.toBeNull();
});

it("activates the focused action with Space or Enter", async () => {
  using fixture = setup();
  const first = showContextMenuFallback(items);
  press(" ");
  await expect(first).resolves.toBe("rename");
  const second = showContextMenuFallback(items);
  press("Enter");
  await expect(second).resolves.toBe("rename");
  expect(fixture.origin.matches(":focus-visible")).toBe(true);
  const pointer = showContextMenuFallback(items, { x: 100, y: 100 });
  await userEvent.click(page.getByRole("menuitem", { name: "Rename", exact: true }));
  await expect(pointer).resolves.toBe("rename");
  expect(document.activeElement).toBe(fixture.origin);
  expect(fixture.origin.matches(":focus-visible")).toBe(false);
});

it("closes on Tab and returns focus to the opener so Tab continues from there", async () => {
  using fixture = setup();
  const result = showContextMenuFallback(items);
  expect(press("Tab").defaultPrevented).toBe(false);
  await expect(result).resolves.toBeNull();
  expect(document.activeElement).toBe(fixture.origin);
});

it("closes without taking focus back when focus moves elsewhere", async () => {
  using _fixture = setup();
  const result = showContextMenuFallback(items);
  const destination = document.createElement("button");
  document.body.append(destination);
  using _destination = { [Symbol.dispose]: () => destination.remove() };
  destination.focus();
  await expect(result).resolves.toBeNull();
  expect(document.activeElement).toBe(destination);
});

it("takes thumb Back and Forward presses so the app router stays put", () => {
  using _fixture = setup();
  void showContextMenuFallback(items);
  for (const button of [3, 4]) {
    const event = new MouseEvent("mouseup", { button, bubbles: true, cancelable: true });
    document.activeElement!.dispatchEvent(event);
    // Chromium runs history back/forward on a thumb-button mouseup nobody cancelled.
    expect(event.defaultPrevented).toBe(true);
  }
  expect(isContextMenuOpen()).toBe(true);
});

// NVDA browse mode sends Shift+F10 without keyboard focus on the opener, so the opener does
// not match :focus-visible; the caller's keyboard source must still start on the first action.
it("starts a keyboard-sourced menu on its first action when the opener was focused by pointer", async () => {
  using fixture = setup();
  fixture.origin.blur();
  await userEvent.click(fixture.origin);
  expect(fixture.origin.matches(":focus-visible")).toBe(false);
  void createLocalApi().contextMenu.show(items, { x: 0, y: 0 }, "keyboard");
  expect(label()).toBe("Rename");
});

it("keeps focus on the parent menu when leaving a submenu onto a non-action area", async () => {
  using fixture = setup();
  const result = showContextMenuFallback(items);
  const parentMenu = document.querySelector<HTMLElement>(
    '[data-context-menu="true"][data-level="0"]',
  )!;
  const copyTrigger = [...parentMenu.querySelectorAll("button")].find(
    (button) => button.textContent === "Copy",
  )!;
  await userEvent.hover(copyTrigger);

  const submenu = document.querySelector<HTMLElement>(
    '[data-context-menu="true"][data-level="1"]',
  )!;
  const pathButton = [...submenu.querySelectorAll("button")].find(
    (button) => button.textContent === "Path",
  )!;
  await userEvent.hover(pathButton);
  expect(label()).toBe("Path");

  const separator = parentMenu.querySelector<HTMLElement>('[data-context-menu-separator="true"]')!;
  await userEvent.hover(separator);

  expect(document.querySelector('[data-context-menu="true"][data-level="1"]')).toBeNull();
  expect(isContextMenuOpen()).toBe(true);
  expect(document.activeElement).toBe(parentMenu);

  press("ArrowDown");
  expect(label()).toBe("Rename");
  press("Escape");
  expect(document.activeElement).toBe(fixture.origin);
  await expect(result).resolves.toBeNull();
});

it("closes an open menu and submenu on Escape before a Base UI dialog beneath it", async () => {
  await using _screen = await render(
    createElement(
      DialogPrimitive.Root,
      { defaultOpen: true },
      createElement(
        DialogPrimitive.Portal,
        null,
        createElement(
          DialogPrimitive.Popup,
          null,
          createElement("button", { type: "button" }, "Dialog action"),
        ),
      ),
    ),
  );
  using _menuCleanup = { [Symbol.dispose]: () => dismissContextMenu() };

  const dialog = page.getByRole("dialog");
  await expect.element(dialog).toBeVisible();
  // The dialog moves focus to its first action a frame after it opens. Opening the menu
  // before that frame lets that late focus close the menu.
  const openerLocator = page.getByRole("button", { name: "Dialog action" });
  await expect.element(openerLocator).toHaveFocus();
  const opener = openerLocator.element() as HTMLButtonElement;

  const result = showContextMenuFallback(items, undefined, "keyboard");
  press("End");
  const parent = document.activeElement;
  press("ArrowRight");
  expect(label()).toBe("Path");

  await userEvent.keyboard("{Escape}");
  expect(document.activeElement).toBe(parent);
  expect(isContextMenuOpen()).toBe(true);
  await expect.element(dialog).toBeVisible();

  await userEvent.keyboard("{Escape}");
  await expect(result).resolves.toBeNull();
  expect(isContextMenuOpen()).toBe(false);
  expect(document.activeElement).toBe(opener);
  await expect.element(dialog).toBeVisible();

  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
});
