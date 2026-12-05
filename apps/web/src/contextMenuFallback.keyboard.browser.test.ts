import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { createElement } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { fakeTimers, render } from "../test/render";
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
  using _fixture = setup();
  const first = showContextMenuFallback(items);
  press(" ");
  await expect(first).resolves.toBe("rename");
  const second = showContextMenuFallback(items);
  press("Enter");
  await expect(second).resolves.toBe("rename");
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

it("keeps a fallback context submenu open while moving diagonally across a lower sibling", async () => {
  using _fixture = setup();
  const menuItems = [
    {
      id: "snooze",
      label: "Snooze",
      children: [
        { id: "snooze:1h", label: "In 1 hour" },
        { id: "snooze:tomorrow", label: "Tomorrow" },
        { id: "snooze:week", label: "Next week" },
        { id: "snooze:forever", label: "Until I reopen" },
      ],
    },
    { id: "rename", label: "Rename" },
    { id: "delete", label: "Delete", destructive: true },
  ];
  const result = showContextMenuFallback(menuItems, { x: 40, y: 40 });
  const parentMenu = document.querySelector<HTMLElement>(
    '[data-context-menu="true"][data-level="0"]',
  )!;
  const snoozeTrigger = [...parentMenu.querySelectorAll("button")].find(
    (button) => button.textContent === "Snooze",
  )!;
  const deleteButton = [...parentMenu.querySelectorAll("button")].find(
    (button) => button.textContent === "Delete",
  )!;

  await userEvent.hover(snoozeTrigger);
  const submenu = document.querySelector<HTMLElement>(
    '[data-context-menu="true"][data-level="1"]',
  )!;
  const bottomOption = [...submenu.querySelectorAll("button")].find(
    (button) => button.textContent === "Until I reopen",
  )!;

  const triggerRect = snoozeTrigger.getBoundingClientRect();
  const deleteRect = deleteButton.getBoundingClientRect();
  const bottomRect = bottomOption.getBoundingClientRect();
  const startX = triggerRect.left + triggerRect.width * 0.6;
  const startY = triggerRect.bottom + 1;
  const midX = triggerRect.right - 6;
  const midY = deleteRect.top + deleteRect.height / 2;

  {
    using _timers = fakeTimers();
    snoozeTrigger.dispatchEvent(
      new MouseEvent("mouseleave", {
        bubbles: false,
        clientX: startX,
        clientY: startY,
        relatedTarget: deleteButton,
      }),
    );
    vi.advanceTimersByTime(15);
    deleteButton.dispatchEvent(
      new MouseEvent("mouseenter", {
        bubbles: false,
        clientX: midX,
        clientY: midY,
        relatedTarget: snoozeTrigger,
      }),
    );
    document.dispatchEvent(
      new MouseEvent("mousemove", {
        bubbles: true,
        clientX: midX,
        clientY: midY,
      }),
    );

    expect(document.querySelector('[data-context-menu="true"][data-level="1"]')).toBe(submenu);
    expect(document.activeElement).not.toBe(deleteButton);

    vi.advanceTimersByTime(15);
    submenu.dispatchEvent(
      new MouseEvent("mouseenter", {
        bubbles: false,
        clientX: bottomRect.left + 8,
        clientY: bottomRect.top + 8,
        relatedTarget: deleteButton,
      }),
    );
  }

  await userEvent.click(bottomOption);
  await expect(result).resolves.toBe("snooze:forever");
});

it("cancels a pending submenu safe-polygon hover when keyboard navigation preserves the submenu", async () => {
  using _fixture = setup();
  const menuItems = [
    {
      id: "snooze",
      label: "Snooze",
      children: [
        { id: "snooze:1h", label: "In 1 hour" },
        { id: "snooze:week", label: "Next week" },
      ],
    },
    { id: "delete", label: "Delete", destructive: true },
  ];
  void showContextMenuFallback(menuItems, { x: 40, y: 40 });
  const parentMenu = document.querySelector<HTMLElement>(
    '[data-context-menu="true"][data-level="0"]',
  )!;
  const snoozeTrigger = [...parentMenu.querySelectorAll("button")].find(
    (button) => button.textContent === "Snooze",
  )!;
  const deleteButton = [...parentMenu.querySelectorAll("button")].find(
    (button) => button.textContent === "Delete",
  )!;

  await userEvent.hover(snoozeTrigger);
  const triggerRect = snoozeTrigger.getBoundingClientRect();
  const deleteRect = deleteButton.getBoundingClientRect();

  {
    using _timers = fakeTimers();
    snoozeTrigger.dispatchEvent(
      new MouseEvent("mouseleave", {
        bubbles: false,
        clientX: triggerRect.left + triggerRect.width * 0.6,
        clientY: triggerRect.bottom + 1,
        relatedTarget: deleteButton,
      }),
    );
    deleteButton.dispatchEvent(
      new MouseEvent("mouseenter", {
        bubbles: false,
        clientX: triggerRect.right - 6,
        clientY: deleteRect.top + deleteRect.height / 2,
        relatedTarget: snoozeTrigger,
      }),
    );
    press("Home");
    vi.advanceTimersByTime(60);
  }

  expect(document.querySelector('[data-context-menu="true"][data-level="1"]')).not.toBeNull();
  expect(document.activeElement).toBe(snoozeTrigger);
});
