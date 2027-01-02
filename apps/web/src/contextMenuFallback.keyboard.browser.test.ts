import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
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

async function resizeWindow(width: number, height: number) {
  if (window.innerWidth === width && window.innerHeight === height) return;
  const resized = new Promise((resolve) =>
    window.addEventListener("resize", resolve, { once: true }),
  );
  await page.viewport(width, height);
  await resized;
}

it("stays on screen when the window shrinks and returns when it grows back", async () => {
  const { innerWidth, innerHeight } = window;
  await using _viewport = {
    [Symbol.asyncDispose]: () => resizeWindow(innerWidth, innerHeight),
  };
  await resizeWindow(1280, 800);
  using _fixture = setup();
  const result = showContextMenuFallback(items, { x: 1100, y: 700 });
  const menu = document.querySelector("[data-context-menu='true']")!;
  await vi.waitFor(() => expect(menu.getBoundingClientRect().bottom).toBeLessThanOrEqual(800));
  const opened = menu.getBoundingClientRect().toJSON();
  press("End");
  press("ArrowRight");
  expect(label()).toBe("Path");

  await resizeWindow(600, 400);
  const rect = menu.getBoundingClientRect();
  expect(rect.left).toBeGreaterThanOrEqual(0);
  expect(rect.top).toBeGreaterThanOrEqual(0);
  expect(rect.right).toBeLessThanOrEqual(600);
  expect(rect.bottom).toBeLessThanOrEqual(400);
  expect(document.querySelector("[data-level='1']")).toBeNull();
  expect(label()).toBe("Copy");

  await resizeWindow(1280, 800);
  expect(menu.getBoundingClientRect().toJSON()).toEqual(opened);
  press("Home");
  press("Enter");
  await expect(result).resolves.toBe("rename");
});

it("keeps the chosen submenu action when the window shrinks and both menus still fit", async () => {
  const { innerWidth, innerHeight } = window;
  await using _viewport = {
    [Symbol.asyncDispose]: () => resizeWindow(innerWidth, innerHeight),
  };
  await resizeWindow(1280, 800);
  using _fixture = setup();
  const result = showContextMenuFallback(items, { x: 40, y: 40 });
  press("End");
  press("ArrowRight");
  press("ArrowDown");
  expect(label()).toBe("Branch");

  await resizeWindow(1200, 800);
  expect(label()).toBe("Branch");
  press("Enter");
  await expect(result).resolves.toBe("branch");
});
