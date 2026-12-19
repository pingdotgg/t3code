import { assert, describe, it } from "@effect/vitest";

import {
  escapeTakenBeforeDictation,
  isShortcutBlockedByOpenLayer,
  openConfirmation,
  openEscapeLayer,
  openFloatingLayer,
  queryOnScreen,
  shouldTypeToFocusComposer,
} from "./typeToFocus.ts";

// Recent threads stay mounted, hidden, so the page can hold a menu a hidden thread left open.
const element = (name: string, hidden: boolean) =>
  ({
    name,
    closest: (selector: string) => (selector === "[hidden]" && hidden ? {} : null),
  }) as unknown as Element;

const documentWith = (elements: ReadonlyArray<Element>) =>
  ({ querySelectorAll: () => elements }) as unknown as Document;

describe("queryOnScreen", () => {
  it("skips matches inside a hidden thread", () => {
    const hidden = element("hidden thread's menu", true);
    const shown = element("shown thread's menu", false);
    assert.strictEqual(queryOnScreen("[x]", documentWith([hidden, shown])), shown);
    assert.isNull(openFloatingLayer(documentWith([hidden])));
  });
});

describe("openEscapeLayer", () => {
  it("counts the open narrow right panel sheet, which Escape closes before it stops a turn", () => {
    const sheet = element("narrow right panel", false);
    const page = {
      querySelectorAll: (selector: string) =>
        selector.split(",").includes("dialog[data-sheet]:modal") ? [sheet] : [],
    } as unknown as Document;
    assert.strictEqual(openEscapeLayer(page), sheet);
    assert.isNull(openFloatingLayer(page));
  });
});

describe("isShortcutBlockedByOpenLayer", () => {
  it("holds the right panel's maximize shortcut while a menu or dialog is open", () => {
    const menu = documentWith([element("open menu", false)]);
    assert.isTrue(isShortcutBlockedByOpenLayer("rightPanel.toggleMaximized", menu));
    assert.isFalse(isShortcutBlockedByOpenLayer("rightPanel.toggleMaximized", documentWith([])));
  });
});

describe("openConfirmation", () => {
  it("finds an open confirmation, so Reopen Closed Tab waits for its answer", () => {
    const confirmation = element("delete confirmation", false);
    const page = {
      querySelectorAll: (selector: string) =>
        selector.startsWith('[role="alertdialog"]') ? [confirmation] : [],
    } as unknown as Document;
    assert.strictEqual(openConfirmation(page), confirmation);
    assert.isNull(openConfirmation(documentWith([])));
  });
});

describe("shouldTypeToFocusComposer", () => {
  it("leaves Space and Shift+Space to a focused table preview, which scrolls with them", () => {
    const table = {
      closest: () => null,
      getAttribute: (name: string) => (name === "aria-keyshortcuts" ? "Space Shift+Space" : null),
      parentElement: null,
      ownerDocument: documentWith([]),
    } as unknown as Element;
    const press = (key: string, shift: boolean) =>
      shouldTypeToFocusComposer(
        {
          key,
          code: "",
          shift,
          ctrl: false,
          alt: false,
          meta: false,
          composing: false,
          editable: false,
          defaultPrevented: false,
          modal: false,
        },
        table,
      );
    assert.isFalse(press(" ", false));
    assert.isFalse(press(" ", true));
    assert.isTrue(press("a", false));
  });

  it("leaves letters to a focused browser preview, as apps/web (#58567)", () => {
    const preview = {
      closest: (selector: string) => (selector === "[data-preview-tab]" ? {} : null),
      getAttribute: () => null,
      parentElement: null,
      ownerDocument: documentWith([]),
    } as unknown as Element;
    assert.isFalse(
      shouldTypeToFocusComposer(
        {
          key: "a",
          code: "KeyA",
          shift: false,
          ctrl: false,
          alt: false,
          meta: false,
          composing: false,
          editable: false,
          defaultPrevented: false,
          modal: false,
        },
        preview,
      ),
    );
  });
});

describe("escapeTakenBeforeDictation", () => {
  // `closest` answers from `ancestors`, by selector.
  const node = (ancestors: Readonly<Record<string, object>>) =>
    ({ closest: (selector: string) => ancestors[selector] ?? null }) as unknown as Element;
  const pane = {};
  const page = (findBars: ReadonlyArray<Element>) =>
    ({
      querySelectorAll: (selector: string) =>
        selector === "[data-thread-find-bar]" ? findBars : [],
    }) as unknown as Document;

  it("leaves Escape to a find bar or the focused chat's thread find, as apps/web (#57030, #57159)", () => {
    const prompt = node({});
    assert.isFalse(escapeTakenBeforeDictation(prompt, page([])));
    assert.isTrue(escapeTakenBeforeDictation(node({ '[role="search"]': {} }), page([])));
    assert.isTrue(escapeTakenBeforeDictation(prompt, page([node({})])));
    const sideChatPrompt = node({ "[data-side-chat-pane]": pane });
    assert.isFalse(escapeTakenBeforeDictation(sideChatPrompt, page([node({})])));
    assert.isTrue(
      escapeTakenBeforeDictation(sideChatPrompt, page([node({ "[data-side-chat-pane]": pane })])),
    );
  });
});
