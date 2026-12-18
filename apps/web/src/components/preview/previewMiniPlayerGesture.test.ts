import { describe, expect, it } from "vite-plus/test";
import {
  type PreviewMiniPlayerGesture,
  stepPreviewMiniPlayerGesture,
} from "./previewMiniPlayerGesture";

const container = { width: 1_440, height: 900 };
const frame = { x: 996, y: 433, width: 268, height: 179 };
const gesture: PreviewMiniPlayerGesture = {
  pointerId: 1,
  pointerType: "mouse",
  pointerX: 996,
  pointerY: 433,
  frame,
  direction: "northwest",
  source: { width: 1_200, height: 800 },
  moved: true,
};
const pointer = { pointerId: 1, pointerType: "mouse", buttons: 1, clientX: 936, clientY: 393 };

describe("stepPreviewMiniPlayerGesture", () => {
  it("ends on a move without the primary button instead of following the hover", () => {
    expect(stepPreviewMiniPlayerGesture(gesture, pointer, container).kind).toBe("resize");
    expect(stepPreviewMiniPlayerGesture(gesture, { ...pointer, buttons: 0 }, container)).toEqual({
      kind: "end",
    });
    expect(stepPreviewMiniPlayerGesture(gesture, { ...pointer, buttons: 2 }, container)).toEqual({
      kind: "end",
    });
    expect(stepPreviewMiniPlayerGesture(gesture, { ...pointer, pointerId: 2 }, container)).toEqual({
      kind: "ignore",
    });
  });
});
