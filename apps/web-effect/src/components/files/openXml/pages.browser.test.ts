import { expect, it } from "@effect/vitest";

import { messagesFor } from "../../../i18n/messages.ts";
import { mountSlides, mountWord } from "./pages.ts";

const callbacks = { opened: () => {}, details: () => {}, page: () => {}, error: () => {} };

it("Word and slides previews take focus, so Space scrolls them, as apps/web", () => {
  for (const mount of [mountWord, mountSlides]) {
    const node = document.createElement("div");
    document.body.append(node);
    const renderer = mount(node, new ArrayBuffer(0), messagesFor("en"), callbacks);
    const scroller = node.querySelector<HTMLElement>("[data-office-pages]");
    expect(scroller?.tabIndex).toBe(0);
    expect(scroller?.getAttribute("aria-keyshortcuts")).toBe("Space Shift+Space");
    renderer.close();
    node.remove();
  }
});
