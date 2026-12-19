import { Locator } from "effect/ui/testing";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { Component } from "effect/ui";

import {
  AskOffice,
  OfficePreviewMessage,
  OfficePreviewNoDeps,
  OpenOffice,
} from "./OfficePreview.ts";

it.effect("an ODS sheet with values beyond the preview columns is not called empty", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(OfficePreviewNoDeps, {
      url: "/files/wide.ods",
      name: "wide.ods",
      kind: "ods",
      theme: "dark",
    });
    s.next(
      OpenOffice,
      OfficePreviewMessage.ReceivedSheets({
        sheets: [
          {
            name: "Wide",
            rows: [],
            truncated: true,
            rowCount: 0,
            columns: 0,
            rowIndexes: null,
            columnIndexes: null,
          },
        ],
      }),
    )
      .expect(Locator.text("This sheet has values beyond the previewed columns."))
      .toExist()
      .expect(Locator.text("This sheet is empty."))
      .toBeAbsent()
      .end(OpenOffice);
  }),
);

it.effect("an EPUB chapter picker keeps a right-to-left chapter title right to left", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(OfficePreviewNoDeps, {
      url: "/files/book.epub",
      name: "book.epub",
      kind: "epub",
      theme: "dark",
    });
    s.next(
      OpenOffice,
      OfficePreviewMessage.ReceivedBook({
        book: {
          first: 0,
          rtl: false,
          chapters: [
            { title: "Claude يكتب الفصل", linear: true },
            { title: "Two", linear: true },
          ],
          contents: [],
        },
      }),
    )
      .expect(HtmlLocator.role("combobox", { name: "Chapter" }))
      .toHaveAttribute("dir", "rtl")
      .resolve(AskOffice, Component.noop)
      .end(OpenOffice);
  }),
);
