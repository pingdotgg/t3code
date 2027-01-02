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

it("dismisses an open menu on window resize and removes its resize listener", async () => {
  const initialViewport = { width: window.innerWidth, height: window.innerHeight };
  await setViewportAndWait(1280, 800);
  await using _viewport = {
    [Symbol.asyncDispose]: () => setViewportAndWait(initialViewport.width, initialViewport.height),
  };
  using fixture = setup();
  const addListener = vi.spyOn(window, "addEventListener");
  const removeListener = vi.spyOn(window, "removeEventListener");
  try {
    const result = showContextMenuFallback([...items, { id: "close-all", label: "Close all" }], {
      x: 1100,
      y: 100,
    });
    const menu = document.querySelector<HTMLElement>("[data-context-menu='true']");
    await expect
      .poll(() => menu?.getBoundingClientRect().right ?? Infinity)
      .toBeLessThanOrEqual(1280);
    expect(menu?.getBoundingClientRect().left).toBeGreaterThan(600);
    press("End");
    expect(label()).toBe("Close all");

    await page.viewport(600, 800);
    await expect.poll(() => isContextMenuOpen()).toBe(false);
    expect(document.querySelector("[data-context-menu='true']")).toBeNull();
    expect(document.activeElement).toBe(fixture.origin);
    press("Enter");
    await expect(result).resolves.toBeNull();

    const addedResize = addListener.mock.calls.find(([type]) => type === "resize")?.[1];
    expect(addedResize).toBeTypeOf("function");
    expect(removeListener).toHaveBeenCalledWith("resize", addedResize);
  } finally {
    addListener.mockRestore();
    removeListener.mockRestore();
  }
});
