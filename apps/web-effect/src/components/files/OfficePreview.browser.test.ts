import * as Component from "effect/ui/Component";
import * as BrowserHost from "effect/ui/html/BrowserHost";
import * as Html from "effect/ui/html/Html";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { expect as expectElement } from "vite-plus/test";

import { I18n } from "../../i18n/I18n.ts";
import { AskOffice, OfficePreviewNoDeps, OfficeWorker, OpenOffice } from "./OfficePreview.ts";
import { makeBrowserApp } from "../../../testkit/PlayApp.ts";

const rows = [
  ["name", "city", "note"],
  ["Ann", "=1+1", "-5"],
  ["-5 m", "-5", "-5"],
  ...Array.from({ length: 40 }, (_, i) => [`n${i + 3}`, "c", "d"]),
];

// The office worker imports its parsers on demand, which vitest's browser runner cannot load in a
// worker, so it answers here as apps/web's officePreview.worker does.
const worker = Layer.succeed(OfficeWorker, {
  start: Effect.void,
  post: () => Effect.void,
  stop: Effect.void,
  ask: (request) =>
    Effect.succeed(
      request.type === "sheet-page"
        ? {
            type: "sheet-page" as const,
            sheet: request.sheet,
            index: request.index,
            rows: rows.slice(request.index * 32, request.index * 32 + 32),
          }
        : {
            type: "ods" as const,
            sheets: [
              {
                name: "People",
                rows: rows.slice(0, 32),
                truncated: false,
                rowCount: rows.length,
                columns: 3,
                rowIndexes: undefined,
                columnIndexes: undefined,
                // The numeric cells: a string cell "-5" stays text.
                signedNumberColumns: { 1: [2], 2: [2] },
              },
            ],
          },
    ),
});

const OfficePreview = OfficePreviewNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(OpenOffice.layer, AskOffice.layer).pipe(
      Layer.provideMerge(worker),
      Layer.provide(FetchHttpClient.layer),
    ),
    { local: true },
  ),
);

const Host = Html.component({
  name: "OfficePreviewHost",
  props: Schema.Struct({ url: Schema.String }),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    I18n(h, {
      props: {},
      view: () =>
        h.div.class("flex h-[600px] w-[700px] flex-col").children(
          OfficePreview(h, {
            props: { url: h.props.url, name: "people.ods", kind: "ods", theme: "dark" },
          }),
        ),
    }),
});

it.live("copies selected ODS cells as rows and columns", () =>
  Effect.gen(function* () {
    const url = yield* Effect.acquireRelease(
      Effect.sync(() => URL.createObjectURL(new Blob(["ods"]))),
      (url) => Effect.sync(() => URL.revokeObjectURL(url)),
    );
    const container = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement("div"))),
      (container) => Effect.sync(() => container.remove()),
    );
    yield* Layer.build(BrowserHost.mount(Host, { url }, container));
    const at = (row: number, column: number) =>
      container.querySelector(`[data-preview-row="${row}"] [aria-colindex="${column}"]`);
    const cell = (row: number, column: number) => {
      const node = at(row, column);
      if (!node) throw new Error(`Cell ${row}:${column} is not on the page`);
      return node;
    };
    yield* Effect.promise(() =>
      expectElement.poll(() => at(2, 3), { timeout: 20_000 }).not.toBeNull(),
    );
    /** What Copy writes for the selection, or null when the browser copies itself. */
    const copy = (from: [Element, number], to: [Element, number]) => {
      const point = ([node, offset]: [Element, number]) =>
        [node.firstChild ?? node, offset] as const;
      document.getSelection()!.setBaseAndExtent(...point(from), ...point(to));
      const clipboardData = new DataTransfer();
      const event = new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData });
      return from[0].dispatchEvent(event) ? null : clipboardData.getData("text/plain");
    };
    // A numeric cell's signed value goes without the apostrophe; signed text keeps it.
    expect(copy([cell(0, 1), 0], [cell(2, 3), 2])).toBe(
      "name\tcity\tnote\r\nAnn\t'=1+1\t-5\r\n'-5 m\t'-5\t-5",
    );
    // A half-selected cell gives its selected half.
    expect(copy([cell(1, 2), 1], [cell(2, 1), 2])).toBe("\t1+1\t-5\r\n'-5");
    // One cell stays the browser's.
    expect(copy([cell(1, 1), 0], [cell(1, 1), 2])).toBeNull();

    // Rows of a later page copy their own values.
    container.querySelector<HTMLButtonElement>('[aria-label="Next rows"]')!.click();
    yield* Effect.promise(() =>
      expectElement.poll(() => at(33, 2), { timeout: 20_000 }).not.toBeNull(),
    );
    expect(copy([cell(32, 1), 0], [cell(33, 2), 1])).toBe("n32\tc\td\r\nn33\tc");
  }).pipe(Effect.provide(makeBrowserApp())),
);
