import { Story } from "effect/ui/testing";
import { assert, describe, it } from "@effect/vitest";

import { holdsPosition, Self } from "./Tooltip.ts";

const closed = { open: false, opened: false };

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

  it("holds its place once the pointer leaves the trigger, when asked, as apps/web (#52056)", () => {
    const hold = { holdPositionOnExit: true };
    assert.isFalse(holdsPosition(hold, { hovered: true, inArea: true }));
    assert.isTrue(holdsPosition(hold, { hovered: false, traveling: true }));
    assert.isTrue(holdsPosition(hold, { hovered: false, inArea: true }));
    assert.isFalse(holdsPosition({}, { hovered: false, inArea: true }));
  });
});
