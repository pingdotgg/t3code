import { assert, describe, it } from "@effect/vitest";

import { openFloatingLayer, queryOnScreen } from "./typeToFocus.ts";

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
