import { assert, describe, it } from "@effect/vitest";
import { OrchestrationMessageContext, type PreviewAnnotationPayload } from "@t3tools/contracts";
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
});
