import { describe, expect, it } from "vite-plus/test";

import { composerOwnsPress, type OwnerElement, SIDE_CHAT_PANE } from "./shortcutOwner.ts";

// A stand-in element: the side chat pane it is, if any, and its parent.
const node = (pane: string | null, parent: OwnerElement | null = null): OwnerElement => {
  const self: OwnerElement = {
    getAttribute: (name) => (name === "data-side-chat-pane" ? pane : null),
    closest: (selector) =>
      selector === SIDE_CHAT_PANE && pane !== null ? self : (parent?.closest(selector) ?? null),
  };
  return self;
};

describe("composer shortcut owner", () => {
  const mainPrompt = node(null, node(null));
  const pane = node("side-1");
  const sidePrompt = node(null, pane);
  const sideMenuItem = node(null, node(null, pane));

  it("gives a press to the chat whose pane holds focus", () => {
    expect(composerOwnsPress(null, mainPrompt)).toBe(true);
    expect(composerOwnsPress("side-1", mainPrompt)).toBe(false);
    expect(composerOwnsPress("side-1", sidePrompt)).toBe(true);
    expect(composerOwnsPress(null, sidePrompt)).toBe(false);
  });

  it("keeps a press in a side chat's popup with that side chat", () => {
    expect(composerOwnsPress("side-1", sideMenuItem)).toBe(true);
    expect(composerOwnsPress(null, sideMenuItem)).toBe(false);
  });

  it("gives a press with nothing focused to the main chat", () => {
    expect(composerOwnsPress(null, null)).toBe(true);
    expect(composerOwnsPress("side-1", null)).toBe(false);
    expect(composerOwnsPress("side-2", sidePrompt)).toBe(false);
  });
});
