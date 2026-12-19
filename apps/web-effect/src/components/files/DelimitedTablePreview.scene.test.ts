import { decodeFilePreviewText } from "@t3tools/shared/filePreview";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { Locator } from "effect/ui/testing";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { DelimitedTablePreview, MountDelimitedTable } from "./DelimitedTablePreview.ts";

// The binary CSV fixture: "张三" in GBK, which the server reports as binary_file and the
// undecoded path reads again and decodes as GB18030.
const bytes = Uint8Array.from([
  ...new TextEncoder().encode("Name,Role\n"),
  0xd5,
  0xc5,
  0xc8,
  0xfd,
  ...new TextEncoder().encode(",Engineer\n"),
]);

it.effect("a small CSV from the undecoded path draws apps/web's table", () =>
  Effect.gen(function* () {
    const { text } = decodeFilePreviewText(bytes);
    assert.strictEqual(text, "Name,Role\n张三,Engineer\n");
    const s = yield* HtmlScene.make(DelimitedTablePreview, {
      name: "people.csv",
      url: "",
      text,
      sizeBytes: new TextEncoder().encode(text).length,
      delimiter: ",",
    });
    s.expectMount(
      MountDelimitedTable({ url: "", text, sizeBytes: 26, delimiter: ",", allowLargeFile: false }),
    )
      .expect(HtmlLocator.role("status", { name: "Loading file" }))
      .toExist()
      .mounted(MountDelimitedTable, {
        _tag: "meta",
        meta: { count: 2, columns: 2, columnsTruncated: false, complete: true, sizeBytes: 26 },
      })
      .mounted(MountDelimitedTable, { _tag: "sized", sizes: [140, 180] })
      .mounted(MountDelimitedTable, {
        _tag: "rows",
        header: ["Name", "Role"],
        start: 1,
        rows: [["张三", "Engineer"]],
      })
      .expect(HtmlLocator.role("status", { name: "Loading file" }))
      .toBeAbsent()
      .expect(Locator.text("1 row · 2 columns · 1 KB"))
      .toExist()
      .expect(HtmlLocator.role("table", { name: "people.csv" }))
      .toHaveAttribute("aria-rowcount", "2")
      .expect(HtmlLocator.role("columnheader", { name: "Name" }))
      .toHaveAttribute("style", "width:140px")
      .expect(HtmlLocator.role("columnheader", { name: "Role" }))
      .toExist()
      .expect(HtmlLocator.role("rowheader", { name: "1" }))
      .toExist()
      .expect(HtmlLocator.role("cell", { name: "张三" }))
      .toHaveAttribute("style", "width:140px")
      .expect(HtmlLocator.role("cell", { name: "Engineer" }))
      .toHaveAttribute("style", "width:180px");
  }),
);

it.effect("a million-row table widens its row number gutter, as apps/web", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(DelimitedTablePreview, {
      name: "big.csv",
      url: "",
      text: "a\n1\n",
      sizeBytes: 4,
      delimiter: ",",
    });
    s.mounted(MountDelimitedTable, {
      _tag: "meta",
      meta: { count: 1_000_001, columns: 1, columnsTruncated: false, complete: true, sizeBytes: 4 },
    })
      .mounted(MountDelimitedTable, { _tag: "rows", header: ["a"], start: 1, rows: [["1"]] })
      .expect(HtmlLocator.role("rowheader", { name: "1" }))
      .toHaveAttribute("style", "width:72px");
  }),
);

it.effect("an empty table says so, and a worker failure retries on a fresh viewer", () =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(DelimitedTablePreview, {
      name: "empty.tsv",
      url: "https://env.test/empty.tsv",
      text: null,
      sizeBytes: 0,
      delimiter: "\t",
    });
    s.expectMount(
      MountDelimitedTable({
        url: "https://env.test/empty.tsv",
        text: null,
        sizeBytes: 0,
        delimiter: "\t",
        allowLargeFile: false,
      }),
    )
      .mounted(MountDelimitedTable, {
        _tag: "meta",
        meta: { count: 0, columns: 0, columnsTruncated: false, complete: true, sizeBytes: 0 },
      })
      .expect(Locator.text("This file is empty."))
      .toExist()
      .expect(Locator.text("0 rows · 0 columns · 0 bytes"))
      .toExist()
      .mounted(MountDelimitedTable, {
        _tag: "failed",
        failure: { message: "", code: "text-viewer-failed" },
      })
      .expect(HtmlLocator.role("alert"))
      .toHaveText(/Could not load the text viewer/)
      .click(HtmlLocator.role("button", { name: "Try again" }))
      .expect(HtmlLocator.role("status", { name: "Loading file" }))
      .toExist()
      .expectMount(
        MountDelimitedTable({
          url: "https://env.test/empty.tsv",
          text: null,
          sizeBytes: 0,
          delimiter: "\t",
          allowLargeFile: false,
        }),
      );
  }),
);

it.effect("a wide table draws only the columns in view", () =>
  Effect.gen(function* () {
    const header = Array.from({ length: 40 }, (_, column) => `col${column}`);
    const s = yield* HtmlScene.make(DelimitedTablePreview, {
      name: "wide.csv",
      url: "https://env.test/wide.csv",
      text: null,
      sizeBytes: 400,
      delimiter: ",",
    });
    s.expectMount(
      MountDelimitedTable({
        url: "https://env.test/wide.csv",
        text: null,
        sizeBytes: 400,
        delimiter: ",",
        allowLargeFile: false,
      }),
    )
      .mounted(MountDelimitedTable, {
        _tag: "meta",
        meta: { count: 2, columns: 40, columnsTruncated: false, complete: true, sizeBytes: 400 },
      })
      .mounted(MountDelimitedTable, { _tag: "sized", sizes: header.map(() => 128) })
      .mounted(MountDelimitedTable, {
        _tag: "rows",
        header,
        start: 1,
        rows: [header.map((_, column) => `v${column}`)],
      })
      .expect(HtmlLocator.role("columnheader"))
      .toHaveCount(16)
      .mounted(MountDelimitedTable, { _tag: "scrolledColumns", first: 10, end: 14 })
      .expect(HtmlLocator.role("columnheader"))
      .toHaveCount(4)
      .expect(HtmlLocator.role("columnheader", { name: "col10" }))
      .toHaveAttribute("aria-colindex", "11")
      .expect(HtmlLocator.role("cell", { name: "v0" }))
      .toBeAbsent()
      .expect(HtmlLocator.role("cell", { name: "v13" }))
      .toExist();
  }),
);

it.effect("a row keeps the height of a wrapping cell in a column out of view", () =>
  Effect.gen(function* () {
    // The coordinator's cities.csv in a narrow panel: only city and country are in view.
    const s = yield* HtmlScene.make(DelimitedTablePreview, {
      name: "cities.csv",
      url: "https://env.test/cities.csv",
      text: null,
      sizeBytes: 140,
      delimiter: ",",
    });
    s.expectMount(
      MountDelimitedTable({
        url: "https://env.test/cities.csv",
        text: null,
        sizeBytes: 140,
        delimiter: ",",
        allowLargeFile: false,
      }),
    )
      .mounted(MountDelimitedTable, {
        _tag: "meta",
        meta: { count: 4, columns: 4, columnsTruncated: false, complete: true, sizeBytes: 140 },
      })
      .mounted(MountDelimitedTable, { _tag: "sized", sizes: [128, 128, 128, 128] })
      .mounted(MountDelimitedTable, { _tag: "scrolledColumns", first: 0, end: 2 })
      .mounted(MountDelimitedTable, {
        _tag: "rows",
        header: ["city", "country", "population", "notes"],
        start: 1,
        rows: [
          ["Tokyo", "Japan", "37400068", "Largest metro area, by most measures"],
          ["Delhi", "India", "28514000", ""],
          ["Shanghai", "China", "25582000", "Port city"],
        ],
      })
      .mounted(MountDelimitedTable, { _tag: "rowHeights", heights: [{ index: 1, height: 61 }] })
      .expect(HtmlLocator.role("cell", { name: "Largest metro area, by most measures" }))
      .toBeAbsent()
      .expect(Locator.attr("data-preview-row", "1"))
      .toHaveAttribute("style", "min-height:61px")
      .expect(Locator.attr("data-preview-row", "2"))
      .toHaveAttribute("style", false);
  }),
);
