import { describe, expect, it } from "vite-plus/test";
import { isPressMove, trackPenPresses } from "./pressPointer.ts";

const mouse = { pointerId: 1, pointerType: "mouse" };
const pen = { pointerId: 2, pointerType: "pen", buttons: 1 };

describe("isPressMove", () => {
  it("ignores a pen that pressed in a thread pop-out's document", () => {
    using stack = new DisposableStack();
    const frame = document.body.appendChild(document.createElement("iframe"));
    stack.defer(() => frame.remove());
    const popout = frame.contentDocument!;
    trackPenPresses(popout);
    const event = (type: string) =>
      new PointerEvent(type, {
        ...pen,
        bubbles: true,
        buttons: type === "pointerup" ? 0 : 1,
      });

    expect(isPressMove(mouse, pen)).toBe(true);
    popout.dispatchEvent(event("pointerdown"));
    expect(isPressMove(mouse, pen)).toBe(false);
    popout.dispatchEvent(event("pointerup"));
    expect(isPressMove(mouse, pen)).toBe(true);
  });
});
