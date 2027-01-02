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

async function setViewportAndWait(width: number, height: number) {
  if (window.innerWidth === width && window.innerHeight === height) return;
  const resized = new Promise<void>((resolve) =>
    window.addEventListener("resize", () => resolve(), { once: true }),
  );
  await page.viewport(width, height);
  await resized;
}

it("re-clamps an open menu and closes submenus on window resize, then removes its resize listener", async () => {
  const initialViewport = { width: window.innerWidth, height: window.innerHeight };
  await setViewportAndWait(1280, 800);
  await using _viewport = {
    [Symbol.asyncDispose]: () => setViewportAndWait(initialViewport.width, initialViewport.height),
  };
  using _fixture = setup();
  const addListener = vi.spyOn(window, "addEventListener");
  const removeListener = vi.spyOn(window, "removeEventListener");
  try {
    const result = showContextMenuFallback(
      [...items, { id: "close-all", label: "Open in default browser" }],
      {
        x: 1100,
        y: 700,
      },
    );
    const menu = document.querySelector<HTMLElement>("[data-context-menu='true']");
    await expect
      .poll(() => menu?.getBoundingClientRect().right ?? Infinity)
      .toBeLessThanOrEqual(1280);
    expect(menu?.getBoundingClientRect().left).toBeGreaterThan(600);
    expect(menu?.getBoundingClientRect().top).toBeGreaterThan(400);

    // Open the Copy submenu before resizing so we verify submenus close cleanly.
    press("End");
    press("ArrowUp");
    expect(label()).toBe("Copy");
    const submenuTrigger = document.activeElement as HTMLButtonElement;
    press("ArrowRight");
    expect(label()).toBe("Path");
    expect(document.querySelector("[data-level='1']")).not.toBeNull();
    expect(submenuTrigger.getAttribute("aria-expanded")).toBe("true");

    await setViewportAndWait(600, 400);
    expect(isContextMenuOpen()).toBe(true);
    expect(document.querySelector("[data-level='1']")).toBeNull();
    expect(submenuTrigger.getAttribute("aria-expanded")).toBe("false");
    expect(menu?.contains(document.activeElement)).toBe(true);
    const rect = menu!.getBoundingClientRect();
    expect(rect.left).toBeGreaterThanOrEqual(4);
    expect(rect.right).toBeLessThanOrEqual(600);
    expect(rect.top).toBeGreaterThanOrEqual(4);
    expect(rect.bottom).toBeLessThanOrEqual(400);
    const wideButton = [...menu!.querySelectorAll("button")].find(
      (button) => button.textContent === "Open in default browser",
    )!;
    expect(rect.width).toBeGreaterThan(150);
    expect(wideButton.getBoundingClientRect().height).toBeLessThanOrEqual(32);

    press("End");
    expect(label()).toBe("Open in default browser");
    press("Enter");
    await expect(result).resolves.toBe("close-all");

    const addedResize = addListener.mock.calls.find(([type]) => type === "resize")?.[1];
    expect(addedResize).toBeTypeOf("function");
    expect(removeListener).toHaveBeenCalledWith("resize", addedResize);
  } finally {
    addListener.mockRestore();
    removeListener.mockRestore();
  }
});

it("keeps an open menu open on height-only growth after opening from a focused text field", async () => {
  const initialViewport = { width: window.innerWidth, height: window.innerHeight };
  await setViewportAndWait(390, 450);
  await using _viewport = {
    [Symbol.asyncDispose]: () => setViewportAndWait(initialViewport.width, initialViewport.height),
  };
  const input = document.createElement("input");
  input.type = "text";
  document.body.append(input);
  try {
    input.focus();
    const result = showContextMenuFallback(items, { x: 120, y: 200 });
    const menu = document.querySelector<HTMLElement>("[data-context-menu='true']");
    expect(menu).not.toBeNull();
    expect(menu!.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(input);

    // Simulates Android Chrome collapsing the on-screen keyboard after the menu blurs the input.
    await setViewportAndWait(390, 800);
    expect(isContextMenuOpen()).toBe(true);
    expect(document.querySelector("[data-context-menu='true']")).toBe(menu);
    expect(menu!.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(input);
    const rect = menu!.getBoundingClientRect();
    expect(rect.left).toBeGreaterThanOrEqual(4);
    expect(rect.right).toBeLessThanOrEqual(390);
    expect(rect.top).toBeGreaterThanOrEqual(4);
    expect(rect.bottom).toBeLessThanOrEqual(800);

    dismissContextMenu();
    expect(document.activeElement).toBe(input);
    await expect(result).resolves.toBeNull();
  } finally {
    dismissContextMenu();
    input.remove();
  }
});
