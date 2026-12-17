import { createElement } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import JSZip from "jszip";
import "~/index.css";
import { render } from "../../../../test/render";
import Spreadsheet from "./Spreadsheet";

async function openSheet() {
  const book = new JSZip();
  book.file(
    "xl/workbook.xml",
    '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Summary" sheetId="1" r:id="rId1"/><sheet name="Details" sheetId="2" r:id="rId2"/></sheets></workbook>',
  );
  book.file(
    "xl/_rels/workbook.xml.rels",
    '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/></Relationships>',
  );
  book.file(
    "xl/worksheets/sheet1.xml",
    '<worksheet><sheetData><row r="1"><c r="A1"/></row><row r="2"><c r="A2"/></row><row r="4"><c r="B4"><v>42</v></c></row><row r="400"><c r="A400"><v>42</v></c></row></sheetData><mergeCells count="1"><mergeCell ref="A3:B3"/></mergeCells><hyperlinks><hyperlink ref="A3" location="Summary!B4"/><hyperlink ref="A1" location="Summary!B4"/><hyperlink ref="A2" location="Details!C3"/></hyperlinks></worksheet>',
  );
  book.file(
    "xl/worksheets/sheet2.xml",
    '<worksheet><sheetData><row r="3"><c r="C3"><v>23</v></c></row></sheetData></worksheet>',
  );
  const bytes = await book.generateAsync({ type: "arraybuffer" });
  const container = document.createElement("div");
  Object.assign(container.style, { display: "flex", width: "500px", height: "300px" });
  return render(
    createElement(Spreadsheet, {
      bytes,
      view: { digitWidth: 7, themeFonts: { major: "Calibri Light", minor: "Calibri" } },
      onDetails: vi.fn(),
      onError: vi.fn(),
    }),
    { container },
  );
}

it("follows a worksheet hyperlink from the selected XLSX cell with Enter", async () => {
  await using screen = await openSheet();
  const summary = screen.getByRole("grid", { name: "Summary" });
  await expect.element(summary).toBeVisible();
  const root = summary.element() as HTMLElement;
  const canvas = root.querySelector("canvas")!;
  await vi.waitFor(() => {
    const pixel = canvas.getContext("2d")!.getImageData(10, 10, 1, 1).data[0];
    expect(pixel).toBeGreaterThan(0);
    expect(pixel).toBeLessThan(255);
  });
  await page.getByRole("grid", { name: "Summary" }).click({
    position: { x: 76, y: 30 },
  });
  await expect.element(summary).toHaveAttribute("aria-activedescendant", "office-cell-3-1");
  await userEvent.keyboard("{Control>}{Home}{/Control}");
  await expect.element(summary).toHaveAttribute("aria-activedescendant", "office-cell-0-0");
  await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
  await expect.element(summary).toHaveAttribute("aria-activedescendant", "office-cell-0-0");
  await userEvent.keyboard("{Enter}");
  await expect.element(summary).toHaveAttribute("aria-activedescendant", "office-cell-3-1");
  await expect.element(summary).toHaveFocus();
  await userEvent.keyboard("{ArrowUp}");
  await expect.element(summary).toHaveAttribute("aria-activedescendant", "office-cell-2-0");
  await userEvent.keyboard("{Enter}");
  await expect.element(summary).toHaveAttribute("aria-activedescendant", "office-cell-3-1");
  await userEvent.keyboard("{Control>}{Home}{/Control}{Shift>}{ArrowDown}{/Shift}{Enter}");
  await expect.element(summary).toHaveAttribute("aria-activedescendant", "office-cell-2-0");
  await userEvent.keyboard("{Control>}{Home}{/Control}{ArrowRight}{Enter}");
  await expect.element(summary).toHaveAttribute("aria-activedescendant", "office-cell-1-1");
  await userEvent.keyboard("{Control>}{Home}{/Control}{ArrowDown}");
  await expect.element(summary).toHaveAttribute("aria-activedescendant", "office-cell-1-0");
  await userEvent.keyboard("{Enter}");
  const details = screen.getByRole("grid", { name: "Details" });
  await expect.element(details).toHaveAttribute("aria-activedescendant", "office-cell-2-2");
  await expect.element(details).toHaveFocus();
});

it.each(["scroll", "move"] as const)(
  "follows a link outside the painted rows after %s",
  async (action) => {
    await using screen = await openSheet();
    const summary = screen.getByRole("grid", { name: "Summary" });
    await expect.element(summary).toBeVisible();
    const root = summary.element() as HTMLElement;
    root.focus();
    const context = root.querySelector("canvas")!.getContext("2d")!;
    using labels = vi.spyOn(context, "fillText");
    await vi.waitFor(() => expect(root.scrollHeight).toBeGreaterThan(4000));
    root.scrollTop = 4000;
    await vi.waitFor(() =>
      expect(labels.mock.calls.some(([text]) => Number(text) > 100)).toBe(true),
    );
    await expect.element(summary).toHaveAttribute("aria-activedescendant", "office-cell-0-0");
    if (action === "scroll") {
      await userEvent.keyboard("{Enter}");
      await expect.element(summary).toHaveAttribute("aria-activedescendant", "office-cell-3-1");
    } else {
      // Both keys land before the worker can repaint the selection.
      for (const key of ["ArrowDown", "Enter"])
        root.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      const details = screen.getByRole("grid", { name: "Details" });
      await expect.element(details).toHaveAttribute("aria-activedescendant", "office-cell-2-2");
      await expect.element(details).toHaveFocus();
    }
  },
);
