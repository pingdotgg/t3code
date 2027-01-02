import * as HtmlLocator from "effect/ui/html/testing/HtmlLocator";
import * as HtmlScene from "effect/ui/html/testing/HtmlScene";
import * as Locator from "effect/ui/testing/Locator";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { DelimitedTablePreview, MountDelimitedTable } from "./DelimitedTablePreview.ts";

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
      .expect(Locator.text("This file is empty.", { exact: false }))
      .toExist()
      .expect(Locator.text("0 rows · 0 columns · 0 bytes", { exact: false }))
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
