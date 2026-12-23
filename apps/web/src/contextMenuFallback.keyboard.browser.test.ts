import { expect, it } from "vite-plus/test";
import {
  dismissContextMenu,
  isContextMenuOpen,
  showContextMenuFallback,
} from "./contextMenuFallback";
import { enrichContextMenuItemsWithNativeIcons } from "./contextMenuIcons";
import { page, userEvent } from "vite-plus/test/browser";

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

it("rasterizes native menu template icons while preserving brand and checked items", async () => {
  const brandPng = "data:image/png;base64,brand";
  const enriched = await enrichContextMenuItemsWithNativeIcons([
    { id: "heading", label: "Actions", header: true, icon: "copy" },
    { id: "checked", label: "Follow settings", checked: true, icon: "check" },
    { id: "brand", label: "Cursor", iconImage: brandPng },
    { id: "unknown", label: "Unknown", icon: "does-not-exist" },
    {
      id: "copy",
      label: "Copy",
      icon: "copy",
      children: [{ id: "copy-path", label: "Path", icon: "folder" }],
    },
    { id: "copy-again", label: "Copy again", icon: "copy" },
  ]);

  expect(enriched[0]?.iconImage).toBeUndefined();
  expect(enriched[1]?.iconImage).toBeUndefined();
  expect(enriched[2]?.iconImage).toBe(brandPng);
  expect(enriched[3]?.iconImage).toBeUndefined();
  expect(enriched[4]?.icon).toBe("copy");
  expect(enriched[4]?.iconImage).toMatch(/^data:image\/png;base64,/);
  expect(enriched[4]?.children?.[0]?.icon).toBe("folder");
  expect(enriched[4]?.children?.[0]?.iconImage).toMatch(/^data:image\/png;base64,/);
  expect(enriched[5]?.iconImage).toBe(enriched[4]?.iconImage);
});
