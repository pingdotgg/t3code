import { assert, describe, it } from "@effect/vitest";

import {
  openConfirmation,
  openEscapeLayer,
  openFloatingLayer,
  queryOnScreen,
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
