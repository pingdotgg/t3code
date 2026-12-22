import { describe, expect, it } from "vite-plus/test";
import {
  createCsvPreviewDetector,
  filePreviewDelimiter,
  parseDelimitedPreview,
} from "./delimitedPreview.ts";

describe("delimited file previews", () => {
  it("reads a CSV that Windows with Excel labels as an Excel sheet", () => {
    const mimeType = "application/vnd.ms-excel";
    expect(filePreviewDelimiter({ name: "report.csv", mimeType })).toBe(",");
    expect(filePreviewDelimiter({ name: "report.xls", mimeType })).toBeNull();
  });

  it("reads a CSV labeled application/csv", () => {
    expect(filePreviewDelimiter({ name: "report.csv", mimeType: "application/csv" })).toBe(",");
  });

  it("preserves quoted separators, escaped quotes, blank cells and line breaks", () => {
    expect(
      parseDelimitedPreview('\ufeffname,notes,empty\r\n"A, B","say ""hi""\nagain",\r\n', ","),
    ).toEqual({
      rows: [
        ["name", "notes", "empty"],
        ["A, B", 'say "hi"\nagain', ""],
      ],
      truncated: false,
    });
    expect(parseDelimitedPreview("one\ttwo\n\tthree", "\t").rows).toEqual([
      ["one", "two"],
      ["", "three"],
    ]);
  });
  it("detects semicolon-separated CSV from its first records outside quotes", () => {
    expect(parseDelimitedPreview("Mass, kg;Count\n5;2", ",").rows).toEqual([
      ["Mass, kg", "Count"],
      ["5", "2"],
    ]);
    expect(parseDelimitedPreview("a;b\r\n1;2,5", ",").rows).toEqual([
      ["a", "b"],
      ["1", "2,5"],
    ]);
    expect(parseDelimitedPreview('name,notes\nAlice,"a;b;c"', ",").rows).toEqual([
      ["name", "notes"],
      ["Alice", "a;b;c"],
    ]);
    expect(parseDelimitedPreview('"a, b";notes\nAlice;"say ""hi""\nagain"', ",").rows).toEqual([
      ["a, b", "notes"],
      ["Alice", 'say "hi"\nagain'],
    ]);
    expect(
      parseDelimitedPreview(
        'Item;Price, EUR;Notes\nBolt;12,50;"Blue; large"\nNut;9,90;"Red\nMedium"',
        ",",
      ).rows,
    ).toEqual([
      ["Item", "Price, EUR", "Notes"],
      ["Bolt", "12,50", "Blue; large"],
      ["Nut", "9,90", "Red\nMedium"],
    ]);
    expect(parseDelimitedPreview('1,5;2,5;"Blue"', ",").rows).toEqual([["1,5", "2,5", "Blue"]]);
    expect(parseDelimitedPreview("a,b;c", ",").rows).toEqual([["a", "b;c"]]);
    expect(parseDelimitedPreview("id,notes;more;extra\n1,plain\n2,ordinary", ",").rows).toEqual([
      ["id", "notes;more;extra"],
      ["1", "plain"],
      ["2", "ordinary"],
    ]);
    expect(
      parseDelimitedPreview("id,notes;more;extra\n1,plain;other;last\n2,ordinary;next;end", ",")
        .rows,
    ).toEqual([
      ["id", "notes;more;extra"],
      ["1", "plain;other;last"],
      ["2", "ordinary;next;end"],
    ]);
    expect(parseDelimitedPreview('12",name\n24",a;b;c', ",").rows).toEqual([
      ['12"', "name"],
      ['24"', "a;b;c"],
    ]);
    expect(parseDelimitedPreview("a;b\tvalue", "\t").rows).toEqual([["a;b", "value"]]);
    expect(parseDelimitedPreview("\ufeff\r\n\r\nItem;Price\r\nBolt;3,5\r\n", ",").rows).toEqual([
      ["Item", "Price"],
      ["Bolt", "3,5"],
    ]);
    expect(parseDelimitedPreview("\n\nA\tB\n\n1\t2\n", "\t").rows).toEqual([
      ["A", "B"],
      [""],
      ["1", "2"],
    ]);
    expect(parseDelimitedPreview("Name;Qty;Note\nTea;2\nCoffee;1;hot", ",").rows).toEqual([
      ["Name", "Qty", "Note"],
      ["Tea", "2"],
      ["Coffee", "1", "hot"],
    ]);
    expect(parseDelimitedPreview("Name;Price;Note\nTea;1,5\nCoffee;2,50;hot", ",").rows).toEqual([
      ["Name", "Price", "Note"],
      ["Tea", "1,5"],
      ["Coffee", "2,50", "hot"],
    ]);
    expect(
      parseDelimitedPreview("Shipments; Europe; 2026\nSKU123,5 boxes; fragile\nSKU124,6 boxes", ",")
        .rows,
    ).toEqual([["Shipments; Europe; 2026"], ["SKU123", "5 boxes; fragile"], ["SKU124", "6 boxes"]]);
    expect(
      parseDelimitedPreview('Survey; Europe; 2026\n101,1;2\n"102","3,4"\n103,5', ",").rows,
    ).toEqual([["Survey; Europe; 2026"], ["101", "1;2"], ["102", "3,4"], ["103", "5"]]);
  });
  it("respects a standalone sep=; first line without dropping it from the preview", () => {
    expect(parseDelimitedPreview('"sep=;"\nItem;Qty;Price\nTea;2;2,50', ",").rows).toEqual([
      ["sep=;"],
      ["Item", "Qty", "Price"],
      ["Tea", "2", "2,50"],
    ]);
    const detector = createCsvPreviewDetector();
    expect(detector.push("\ufeffse")).toBeUndefined();
    expect(detector.push("p=;")).toBeUndefined();
    expect(detector.push("\r\nItem;Qty;Price\r\n")).toBe(";");
    expect(parseDelimitedPreview('"sep=;",price\nTea,2', ",").rows[1]).toEqual(["Tea", "2"]);
  });
  it("honors a sep=; directive after leading blank lines", () => {
    expect(parseDelimitedPreview("\uFEFF\r\n\nsep=;\na,b,c\n1,2,3", ",").rows).toEqual([
      ["sep=", ""],
      ["a,b,c"],
      ["1,2,3"],
    ]);
    const detector = createCsvPreviewDetector();
    expect(detector.push("\n\r\n")).toBeUndefined();
    expect(detector.push('"sep=;"\r\nItem;Qty')).toBe(";");
  });
  it("recognizes a sep=; directive in any letter case", () => {
    const unquoted = createCsvPreviewDetector();
    expect(unquoted.push("\ufeffSeP")).toBeUndefined();
    expect(unquoted.push("=;\r")).toBe(";");
    expect(createCsvPreviewDetector().push('"SEP=;"\nItem;Qty')).toBe(";");
  });
  it("keeps a proven quoted delimiter when a truncated preview ends early", () => {
    expect(
      parseDelimitedPreview('Mass, kg;"Notes"\n5;very long truncated cell', ",", {
        inputComplete: false,
      }).rows,
    ).toEqual([
      ["Mass, kg", "Notes"],
      ["5", "very long truncated cell"],
    ]);
    const truncatedHeader = createCsvPreviewDetector();
    expect(truncatedHeader.push('a,b;"c;d";still_in_header')).toBeUndefined();
    expect(truncatedHeader.finish(false)).toBe(";");
  });
  it("bounds rows, columns and cell length and reports partial content", () => {
    const table = parseDelimitedPreview(
      Array.from({ length: 101 }, () =>
        Array.from({ length: 31 }, () => "x".repeat(2001)).join(","),
      ).join("\n"),
      ",",
    );
    expect(table.truncated).toBe(true);
    expect(table.rows).toHaveLength(100);
    expect(table.rows[0]).toHaveLength(30);
    expect(table.rows[0]?.[0]).toHaveLength(2000);
    expect(parseDelimitedPreview('a,"unfinished', ",").truncated).toBe(true);
    // A quote inside a skipped column must not open a quoted field.
    expect(
      parseDelimitedPreview('a,b,12","x,""y""\nz",d\ne,f,g', ",", {
        maxColumns: 2,
        detectCsv: false,
      }),
    ).toEqual({
      rows: [
        ["a", "b"],
        ["e", "f"],
      ],
      truncated: true,
    });
  });
  it("reads worker pages beyond the old row, column and cell limits", () => {
    const text = Array.from({ length: 128 }, (_, row) =>
      Array.from({ length: 40 }, (_, column) => `${row}:${column}`).join(","),
    ).join("\n");
    const result = parseDelimitedPreview(text, ",", {
      maxRows: 128,
      maxColumns: 40,
      maxCellLength: 4096,
    });
    expect(result.rows).toHaveLength(128);
    expect(result.rows.at(-1)?.at(-1)).toBe("127:39");
    expect(result.truncated).toBe(false);
    expect(
      parseDelimitedPreview(`"${"x".repeat(3000)}"`, ",", {
        maxRows: 1,
        maxColumns: 1,
        maxCellLength: 4096,
      }).rows[0]?.[0],
    ).toHaveLength(3000);
  });
});
