/// <reference lib="dom" />
import { expect } from "e2e";
import JSZip from "jszip";

import { test, WEB } from "./dume.ts";

async function workbook() {
  const zip = new JSZip();
  const ns = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const sheets = ["Overview", "Actuals", "Forecast"];
  zip.file(
    "xl/workbook.xml",
    `<workbook xmlns:r="${ns}"><sheets>${sheets.map((name, i) => `<sheet name="${name}" sheetId="${i + 1}" r:id="sheet${i + 1}"/>`).join("")}</sheets></workbook>`,
  );
  zip.file(
    "xl/_rels/workbook.xml.rels",
    `<Relationships>${sheets.map((_, i) => `<Relationship Id="sheet${i + 1}" Type="${ns}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join("")}</Relationships>`,
  );
  for (const [i] of sheets.entries()) {
    zip.file(
      `xl/worksheets/sheet${i + 1}.xml`,
      `<worksheet><sheetData><row r="1"><c r="A1"><v>${i + 1}</v></c></row></sheetData></worksheet>`,
    );
  }
  return zip.generateAsync({ type: "uint8array" });
}

test(
  "Another sheet opens after a sheet switch times out",
  WEB,
  async ({ dume, app, browser, screen }) => {
    await dume.project("demo", { "budget.xlsx": await workbook() });
    await dume.open();
    await screen.getByRole("button", "New thread in demo", { exact: true }).tap();
    await browser.keyboard.press("Control+p");
    await screen.getByPlaceholder("Search files…").fill("budget.xlsx");
    await screen.getByRole("option", "budget.xlsx", { exact: false }).tap();
    await screen.getByRole("grid", "Overview").waitFor({ timeout: 120_000 });

    await browser.evaluate(() => {
      const postMessage = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (
        this: Worker,
        request: { method?: string; input?: { sheet?: number } },
        options?: Transferable[] | StructuredSerializeOptions,
      ) {
        // Simulate one blocked sheet load, with every other worker call allowed.
        if (request.method === "show" && request.input?.sheet === 1) {
          Worker.prototype.postMessage = postMessage;
          return;
        }
        Reflect.apply(postMessage, this, [request, options]);
      };
      return null;
    });

    await screen.getByRole("tab", "Actuals").tap();
    await screen.getByText("This sheet could not be opened.").waitFor({ timeout: 40_000 });
    await screen.getByRole("tab", "Forecast").tap();
    try {
      await expect(screen.getByRole("grid", "Forecast")).toBeVisible();
      await expect(screen.getByRole("gridcell", "A1", { exact: true })).toHaveText("3");
    } finally {
      await app.screenshot("forecast-after-timeout");
    }
  },
);
