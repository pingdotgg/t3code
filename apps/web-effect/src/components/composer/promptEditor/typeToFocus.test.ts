import { assert, describe, it } from "@effect/vitest";

import { escapeTakenBeforeDictation, shouldTypeToFocusComposer } from "./typeToFocus.ts";

const documentWith = (elements: ReadonlyArray<Element>) =>
  ({ querySelectorAll: () => elements }) as unknown as Document;

describe("shouldTypeToFocusComposer", () => {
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

  it("keeps Space out of the composer while a video is fullscreen, as apps/web (#67190)", () => {
    const space = {
      key: " ",
      code: "Space",
      shift: false,
      ctrl: false,
      alt: false,
      meta: false,
      composing: false,
      editable: false,
      defaultPrevented: false,
      modal: false,
    };
    const body = (fullscreenElement: object | null) =>
      ({
        closest: () => null,
        getAttribute: () => null,
        parentElement: null,
        ownerDocument: { ...documentWith([]), fullscreenElement },
      }) as unknown as Element;
    assert.isTrue(shouldTypeToFocusComposer(space, body(null)));
    assert.isFalse(shouldTypeToFocusComposer(space, body({})));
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
