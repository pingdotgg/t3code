import { describe, expect, it } from "vite-plus/test";

import { composerOwnsPress, type OwnerElement, SIDE_CHAT_PANE } from "./shortcutOwner.ts";
import { FLOATING_LAYER } from "./promptEditor/typeToFocus.ts";

// A stand-in element: what it is, and its parent.
const node = (
  kind: "pane" | "popup" | "inert" | "plain",
  parent: OwnerElement | null = null,
): OwnerElement => {
  const self: OwnerElement = {
    isConnected: true,
    closest: (selector) => {
      const matches =
        (selector === SIDE_CHAT_PANE && kind === "pane") ||
        (selector === FLOATING_LAYER && kind === "popup") ||
        (selector === "[inert]" && kind === "inert");
      return matches ? self : (parent?.closest(selector) ?? null);
    },
  };
  return self;
};

describe("composer shortcut owner", () => {
  const main = node("plain");
  const mainPrompt = node("plain", main);
  const pane = node("pane");
  const sidePrompt = node("plain", pane);

  it("gives a press to the chat whose pane holds focus", () => {
    expect(composerOwnsPress(mainPrompt, mainPrompt, null)).toBe(true);
    expect(composerOwnsPress(sidePrompt, mainPrompt, null)).toBe(false);
    expect(composerOwnsPress(sidePrompt, sidePrompt, null)).toBe(true);
    expect(composerOwnsPress(mainPrompt, sidePrompt, null)).toBe(false);
  });

  it("gives a portalled popup's press to the pane that last took focus", () => {
    const popupField = node("plain", node("popup"));
    expect(composerOwnsPress(sidePrompt, popupField, pane)).toBe(true);
    expect(composerOwnsPress(mainPrompt, popupField, pane)).toBe(false);
    expect(composerOwnsPress(mainPrompt, popupField, null)).toBe(true);
    // An inert pane, such as one behind a dialog, no longer owns popups.
    const inertPane = node("pane", node("inert"));
    expect(composerOwnsPress(mainPrompt, popupField, inertPane)).toBe(true);
  });

  it("gives a press with nothing focused to the main chat", () => {
    expect(composerOwnsPress(mainPrompt, null, pane)).toBe(true);
    expect(composerOwnsPress(sidePrompt, null, pane)).toBe(false);
  });
});
