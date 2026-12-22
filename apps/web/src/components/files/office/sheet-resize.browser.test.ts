import { createElement } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";
import JSZip from "jszip";
import "~/index.css";
import { act, render } from "../../../../test/render";
import Spreadsheet from "./Spreadsheet";

it("only a plain click or Enter inside the cells follows a hyperlink", async () => {
  const archive = new JSZip();
  archive.file(
    "xl/workbook.xml",
    '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Summary" sheetId="1" r:id="rId1"/></sheets></workbook>',
  );
  archive.file(
    "xl/_rels/workbook.xml.rels",
    '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
  );
  // A1 holds no text: a frame with text waits on fetching its font, which can outlast `vi.waitFor`.
  archive.file(
    "xl/worksheets/sheet1.xml",
    '<worksheet xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheetData><row r="1"><c r="A1"/></row></sheetData><hyperlinks><hyperlink ref="A1:Z60" r:id="rId1"/></hyperlinks></worksheet>',
  );
  archive.file(
    "xl/worksheets/_rels/sheet1.xml.rels",
    '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="https://example.com" TargetMode="External"/></Relationships>',
  );
  const bytes = await archive.generateAsync({ type: "arraybuffer" });
  const container = document.createElement("div");
  Object.assign(container.style, { display: "flex", width: "500px", height: "300px" });
  await using screen = await render(
    createElement(Spreadsheet, {
      bytes,
      view: { digitWidth: 7, themeFonts: { major: "Calibri Light", minor: "Calibri" } },
      onDetails: vi.fn(),
      onError: vi.fn(),
    }),
    { container },
  );
  const summary = screen.getByRole("grid", { name: "Summary" });
  await expect.element(summary).toBeVisible();
  const root = summary.element();
  const canvas = root.querySelector("canvas")!;
  await vi.waitFor(() => {
    expect(canvas.getContext("2d")!.getImageData(10, 10, 1, 1).data[0]).toBeGreaterThan(0);
    expect(canvas.getContext("2d")!.getImageData(10, 10, 1, 1).data[0]).toBeLessThan(255);
  });
  // Synthetic pointer events have no browser pointer to capture.
  using _capture = vi.spyOn(root, "setPointerCapture").mockImplementation(() => {});
  using _release = vi.spyOn(root, "releasePointerCapture").mockImplementation(() => {});
  using open = vi.spyOn(window, "open").mockReturnValue(null);
  const rect = canvas.getBoundingClientRect();
  const click = (clientX: number, clientY: number, shiftKey = false) =>
    act(() => {
      const init = { bubbles: true, pointerId: 1, button: 0, clientX, clientY, shiftKey };
      root.dispatchEvent(new PointerEvent("pointerdown", init));
      root.dispatchEvent(new PointerEvent("pointerup", init));
    });

  await click(rect.left + 76, rect.top + 30, true);
  expect(open).not.toHaveBeenCalled();

  // The edge cell, so the scrollbar press beside it clamps to the same cell.
  await click(rect.left + root.clientWidth - 5, rect.top + 30);
  expect(open).toHaveBeenCalledWith("https://example.com/", "_blank", "noopener,noreferrer");

  // Presses just past the cell area, where native scrollbars sit, beside edge cells.
  await click(rect.left + root.clientWidth + 3, rect.top + 30);
  await click(rect.left + 76, rect.top + root.clientHeight + 3);
  expect(open).toHaveBeenCalledTimes(1);

  root.focus();
  await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
  expect(open).toHaveBeenCalledTimes(1);
  await userEvent.keyboard("{Enter}");
  expect(open).toHaveBeenCalledTimes(2);
});

it("copies the selected cell with Ctrl+C on a non-Latin layout", async () => {
  const archive = new JSZip();
  archive.file(
    "xl/workbook.xml",
    '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Summary" sheetId="1" r:id="rId1"/></sheets></workbook>',
  );
  archive.file(
    "xl/_rels/workbook.xml.rels",
    '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
  );
  archive.file(
    "xl/worksheets/sheet1.xml",
    '<worksheet><sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData></worksheet>',
  );
  const bytes = await archive.generateAsync({ type: "arraybuffer" });
  const container = document.createElement("div");
  Object.assign(container.style, { display: "flex", width: "500px", height: "300px" });
  await using screen = await render(
    createElement(Spreadsheet, {
      bytes,
      view: { digitWidth: 7, themeFonts: { major: "Calibri Light", minor: "Calibri" } },
      onDetails: vi.fn(),
      onError: vi.fn(),
    }),
    { container },
  );
  const summary = screen.getByRole("grid", { name: "Summary" });
  await expect.element(summary).toBeVisible();
  const root = summary.element();
  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
  const init = { bubbles: true, cancelable: true, code: "KeyC", ctrlKey: true };
  // The grid attaches its key listener in an effect that can run after the grid is visible.
  await vi.waitFor(() =>
    expect(root.dispatchEvent(new KeyboardEvent("keydown", { ...init, key: "с" }))).toBe(false),
  );
  // Dvorak types J on this physical key, so it must not copy.
  expect(root.dispatchEvent(new KeyboardEvent("keydown", { ...init, key: "j" }))).toBe(true);
  await vi.waitFor(() => expect(write).toHaveBeenCalledWith("42"));
});
