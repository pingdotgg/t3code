import { assert, describe, it } from "@effect/vitest";
import { OrchestrationMessageContext } from "@t3tools/contracts/composerContext";
import { type PreviewAnnotationPayload } from "@t3tools/contracts/ipc";
import * as Schema from "effect/Schema";

import { previewAnnotationContextRecord } from "./previewAnnotation.ts";

const decodeMessageContext = Schema.decodeUnknownSync(OrchestrationMessageContext);

const longSelector = `body > ${"div:nth-child(1) > ".repeat(120)}button`;
const longTagName = `custom-${"x".repeat(260)}`;
const longFileName = `/repo/${"f".repeat(2_100)}.tsx`;
const longStyleValue = "8px ".repeat(2_100);

const annotation: PreviewAnnotationPayload = {
  id: "ann_1",
  pageUrl: "http://localhost:3000/checkout",
  pageTitle: "Checkout",
  comment: "Make this bigger",
  elements: [
    {
      id: "el_1",
      rect: { x: 0, y: 0, width: 10, height: 10 },
      element: {
        pageUrl: "http://localhost:3000/checkout",
        pageTitle: "Checkout",
        tagName: longTagName,
        selector: longSelector,
        htmlPreview: "<button>Pay</button>",
        componentName: longSelector,
        source: {
          functionName: "Button",
          fileName: longFileName,
          lineNumber: -1,
          columnNumber: 1.5,
        },
        stack: [],
        styles: "color: red;",
        pickedAt: "2026-01-01T00:00:00.000Z",
      },
    },
  ],
  regions: [],
  strokes: [],
  styleChanges: [
    {
      targetId: "el_1",
      selector: longSelector,
      property: "font-size",
      previousValue: longStyleValue,
      value: longStyleValue,
    },
  ],
  screenshot: null,
  createdAt: "2026-01-01T00:00:00.000Z",
};

describe("previewAnnotationContextRecord", () => {
  it("keeps an annotation whose element metadata exceeds the contract limits", () => {
    const record = previewAnnotationContextRecord(annotation);

    assert.deepStrictEqual(decodeMessageContext({ version: 1, records: [record] }).records, [
      record,
    ]);
    const element = record.elements?.[0];
    assert.strictEqual(element?.tagName, `${longTagName.slice(0, 254)}…`);
    assert.strictEqual(element?.selector, `${longSelector.slice(0, 2_047)}…`);
    assert.strictEqual(element?.componentName, `${longSelector.slice(0, 2_047)}…`);
    assert.deepStrictEqual(element?.source, {
      functionName: "Button",
      fileName: `${longFileName.slice(0, 2_047)}…`,
      lineNumber: null,
      columnNumber: null,
    });
    assert.strictEqual(
      record.styleChangeDetails?.[0]?.selector,
      `${longSelector.slice(0, 2_047)}…`,
    );
    const clampedStyleValue = `${longStyleValue.slice(0, 7_999)}…`;
    assert.strictEqual(record.styleChangeDetails?.[0]?.previousValue, clampedStyleValue);
    assert.strictEqual(record.styleChangeDetails?.[0]?.value, clampedStyleValue);
    assert.strictEqual(record.styleChanges[0], `font-size: ${longStyleValue.slice(0, 2_036)}…`);
  });

  it("keeps an annotation with more selected elements and style changes than a record holds, as apps/web (#50553)", () => {
    const [first] = annotation.elements;
    if (first === undefined) throw new Error("The fixture selects an element");
    const elements = Array.from({ length: 60 }, (_, index) => ({
      ...first,
      id: `el_${index}`,
    }));
    const styleChanges = elements.flatMap((target) =>
      ["font-size", "color", "padding", "margin"].map((property) => ({
        targetId: target.id,
        selector: "#pay",
        property,
        previousValue: "",
        value: "1px",
      })),
    );
    const record = previewAnnotationContextRecord({ ...annotation, elements, styleChanges });

    assert.deepStrictEqual(decodeMessageContext({ version: 1, records: [record] }).records, [
      record,
    ]);
    assert.strictEqual(record.elementIds?.length, 50);
    assert.strictEqual(record.elementIds?.[49], "el_49");
  });

  it.each([
    ["a joined emoji", "\u{1F469}\u200D\u{1F4BB}"],
    ["combining marks", "e\u0301\u0302"],
  ])("drops %s that would cross the label limit whole, as apps/web (#50592)", (_name, cluster) => {
    const prefix = "a".repeat(45);
    const record = previewAnnotationContextRecord({
      ...annotation,
      comment: `${prefix}${cluster} and make the button bigger`,
    });
    assert.strictEqual(record.label, `${prefix}…`);
  });
});
