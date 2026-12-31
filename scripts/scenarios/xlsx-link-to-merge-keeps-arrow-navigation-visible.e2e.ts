/// <reference lib="dom" />
import { expect } from "e2e";
import JSZip from "jszip";

import { test, WEB } from "./dume.ts";

function workbook() {
  const ns = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  return new JSZip()
    .file(
      "xl/workbook.xml",
      `<workbook xmlns:r="${ns}"><sheets><sheet name="Budget" sheetId="1" r:id="sheet1"/></sheets></workbook>`,
    )
    .file(
      "xl/_rels/workbook.xml.rels",
      `<Relationships><Relationship Id="sheet1" Type="${ns}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    )
    .file(
      "xl/worksheets/sheet1.xml",
      `<worksheet><cols><col min="1" max="1" hidden="1" width="12" customWidth="1"/></cols>
        <sheetData>
          <row r="1"><c r="A1" t="inlineStr"><is><t>Plan</t></is></c><c r="C1" t="inlineStr"><is><t>Go to plan</t></is></c></row>
          <row r="2"><c r="B2"><v>42</v></c></row>
        </sheetData>
        <mergeCells count="1"><mergeCell ref="A1:B1"/></mergeCells>
        <hyperlinks><hyperlink ref="C1" location="Budget!A1" display="Go to plan"/></hyperlinks>
      </worksheet>`,
    )
    .generateAsync({ type: "uint8array" });
}

test(
  "ArrowDown stays in the visible grid after following a link to a merged cell",
  WEB,
  async ({ dume, app, browser, screen }) => {
    await dume.project("demo", { "budget.xlsx": await workbook() });
    await dume.open();
    await screen.getByRole("button", "New thread in demo", { exact: true }).tap();
    await browser.keyboard.press("Control+p");
    await screen.getByPlaceholder("Search files…").fill("budget.xlsx");
    await screen.getByRole("option", "budget.xlsx", { exact: false }).tap();

    const grid = screen.getByRole("grid", "Budget");
    await grid.waitFor({ timeout: 120_000 });
    await expect
      .poll(() =>
        browser.evaluate(() => {
          const canvas = document.querySelector<HTMLCanvasElement>('[role="grid"] canvas');
          const corner = canvas?.getContext("2d")?.getImageData(5, 5, 1, 1).data;
          return !!corner && corner[3] === 255 && corner[0]! < 250;
        }),
      )
      .toBe(true);
    const link = await browser.evaluate(() => {
      const rect = document.querySelector('[role="grid"] canvas')!.getBoundingClientRect();
      // C1 begins after the row header and the visible part of the merge (column B).
      return { x: rect.x + 132, y: rect.y + 30 };
    });
    await browser.mouse.move(link.x, link.y + 20);
    await browser.mouse.down();
    await browser.mouse.up();
    await expect(grid).toHaveAttribute("aria-activedescendant", "office-cell-1-2");
    await browser.mouse.move(link.x, link.y);
    await browser.mouse.down();
    await browser.mouse.up();
    // Allow either visible address of the merged cell or its stored anchor before testing the move.
    await browser
      .locator(
        '[role="grid"]:is([aria-activedescendant="office-cell-0-0"], [aria-activedescendant="office-cell-0-1"])',
      )
      .waitFor();
    await browser.keyboard.press("ArrowDown");

    try {
      await browser.locator('[role="grid"][aria-activedescendant^="office-cell-1-"]').waitFor();
      expect(await grid.getAttribute("aria-activedescendant")).toBe("office-cell-1-1");
    } finally {
      await app.screenshot("after-moving-down-from-linked-merge");
    }
  },
);
