import { expect, it, vi } from "vite-plus/test";
import { fakeTimers } from "../test/render";
import {
  dismissContextMenu,
  isContextMenuOpen,
  showContextMenuFallback,
} from "./contextMenuFallback";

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
  // Chromium sends mouseenter without a mousemove when a menu opens under a still pointer.
  const third = showContextMenuFallback([...items, { id: "delete", label: "Delete" }]);
  press("Home");
  [...document.querySelectorAll("button")]
    .find((button) => button.textContent === "Delete")!
    .dispatchEvent(new MouseEvent("mouseenter"));
  press("Enter");
  await expect(third).resolves.toBe("rename");
});

it("keeps the RTL menu anchored and enters its submenu with Left", async () => {
  using fixture = setup();
  using _timers = fakeTimers();
  const previous = document.documentElement.dir;
  document.documentElement.dir = "rtl";
  try {
    const position = { x: Math.floor(window.innerWidth / 2), y: 12 };
    const result = showContextMenuFallback(items, position);
    vi.advanceTimersToNextFrame();
    press("End");
    const parent = document.activeElement!;
    const menu = parent.closest('[role="menu"]')!;
    expect(menu.getBoundingClientRect().left).toBe(position.x);
    press("ArrowLeft");
    expect(label()).toBe("Path");
    press("ArrowRight");
    expect(document.activeElement).toBe(parent);
    press("ArrowLeft");
    press("Enter");
    expect(await result).toBe("path");
    expect(document.activeElement).toBe(fixture.origin);
  } finally {
    document.documentElement.dir = previous;
  }
});
