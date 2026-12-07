import { Story } from "effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";

import { Self } from "./Tooltip.ts";

const closed = { open: false, opened: false, traveling: false };

describe("Tooltip", () => {
  it("draws nothing until it first opens, then keeps the popup for its fade-out", () => {
    assert.isFalse(Story.parts(Self, { props: {}, model: closed }).kept);
    const shown = Story.parts(Self, { props: {}, model: { ...closed, open: true, opened: true } });
    assert.isTrue(shown.open);
    assert.isTrue(Story.parts(Self, { props: {}, model: { ...closed, opened: true } }).kept);
  });

  it("keeps a describing popup drawn while closed, so screen readers find it", () => {
    assert.isTrue(Story.parts(Self, { props: { describesTrigger: true }, model: closed }).kept);
  });

  it("stays closed while disabled whatever the Model says", () => {
    const parts = Story.parts(Self, {
      props: { disabled: true },
      model: { ...closed, open: true, opened: true },
    });
    assert.isFalse(parts.open);
  });
});
