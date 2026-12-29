import { expect, it, vi } from "vite-plus/test";
import {
  dismissContextMenu,
  isContextMenuOpen,
  showContextMenuFallback,
} from "./contextMenuFallback";
import { type ThreadPopout, trackInputWindow, useThreadPopoutStore } from "./threadPopoutStore";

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

it("opens in the window that was right-clicked while another one has the keyboard", async () => {
  using stack = new DisposableStack();
  stack.defer(() => dismissContextMenu());
  const frame = document.body.appendChild(document.createElement("iframe"));
  stack.defer(() => frame.remove());
  const popout = frame.contentWindow!;
  trackInputWindow(popout);
  const { popouts } = useThreadPopoutStore.getState();
  useThreadPopoutStore.setState({ popouts: [{ key: "popout", window: popout } as ThreadPopout] });
  stack.defer(() => useThreadPopoutStore.setState({ popouts }));
  const composer = popout.document.body.appendChild(popout.document.createElement("input"));
  const rightClick = (target: Element) =>
    target.dispatchEvent(new PointerEvent("pointerdown", { button: 2, bubbles: true }));
  const windows = { main: document, popout: popout.document };
  const expectMenuIn = (names: ReadonlyArray<string>) =>
    vi.waitFor(() =>
      expect(
        Object.entries(windows).flatMap(([name, doc]) =>
          doc.querySelector("[data-context-menu]") ? [name] : [],
        ),
      ).toEqual(names),
    );

  composer.focus();
  await vi.waitFor(() => expect(popout.document.hasFocus()).toBe(true));
  rightClick(document.body);
  const inMain = showContextMenuFallback(items);
  await expectMenuIn(["main"]);

  // The main window was never active, so it reports no blur when the user goes back to the pop-out.
  composer.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
  await expectMenuIn([]);
  await expect(inMain).resolves.toBeNull();

  window.focus();
  rightClick(composer);
  void showContextMenuFallback(items);
  await expectMenuIn(["popout"]);
});
