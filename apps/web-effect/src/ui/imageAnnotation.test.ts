import { assert, describe, it } from "@effect/vitest";

import {
  annotatedFileName,
  arrowPath,
  erasedIndex,
  type LabelDraft,
  type Mark,
  placeLabel,
} from "./imageAnnotation.ts";

const image = { width: 200, height: 100 };

describe("image annotation", () => {
  it("cuts an arrow at the image's edge and drops one shorter than its stroke", () => {
    assert.isNull(arrowPath({ x: 10, y: 10 }, { x: 12, y: 10 }, 4, image));
    assert.strictEqual(
      arrowPath({ x: 150, y: 50 }, { x: 250, y: 50 }, 4, image)?.split(" M ")[0],
      "M 150 50 L 200 50",
    );
  });

  it("erases the arrow pressed on, or else the last mark whose box holds the press", () => {
    const bounds = { x: 0, y: 0, width: 50, height: 50 };
    const marks: ReadonlyArray<Mark> = [
      { kind: "draw", id: 1, color: "#000", width: 4, path: "M 0 0", bounds },
      { kind: "arrow", id: 2, color: "#000", width: 4, path: "M 0 0" },
      { kind: "draw", id: 3, color: "#000", width: 4, path: "M 1 1", bounds },
    ];
    assert.strictEqual(erasedIndex(marks, { x: 10, y: 10 }, null), 2);
    assert.strictEqual(erasedIndex(marks, { x: 10, y: 10 }, 2), 1);
    assert.strictEqual(erasedIndex(marks, { x: 90, y: 90 }, null), -1);
  });

  it("shrinks a label to fit and keeps it inside the image", () => {
    const draft: LabelDraft = {
      anchor: { x: 190, y: 95 },
      size: 20,
      color: "#fff",
      outline: "#000",
      input: "",
      mark: null,
    };
    // 10px of ink per character at size 20, scaling with the size.
    const measure = (text: string, size: number) => ({
      left: 0,
      right: (text.length * size) / 2,
      ascent: size * 0.8,
      descent: size * 0.2,
    });
    const label = placeLabel(draft, " A much longer label than fits ", image, 1, measure);
    assert.isNotNull(label);
    if (label === null) return;
    assert.isBelow(label.size, 20);
    assert.isAtMost(label.bounds.x + label.bounds.width, image.width + 0.001);
    assert.isAtMost(label.bounds.y + label.bounds.height, image.height + 0.001);
    assert.strictEqual(label.text, "A much longer label than fits");
    assert.isNull(placeLabel(draft, "   ", image, 1, measure));
  });

  it("names a drawing saved as PNG after the original", () => {
    assert.strictEqual(annotatedFileName("shot.heic", "image/png"), "shot.png");
    assert.strictEqual(annotatedFileName("photo.jpg", "image/jpeg"), "photo.jpg");
  });
});
