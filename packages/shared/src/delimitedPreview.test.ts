import { describe, expect, it } from "vite-plus/test";
import {
  createCsvPreviewDetector,
  filePreviewDelimiter,
  parseDelimitedPreview,
} from "./delimitedPreview.ts";

describe("delimited file previews", () => {
  it("falls back to the file name under generic MIME types", () => {
    expect(filePreviewDelimiter({ name: "a.csv", mimeType: "binary/octet-stream" })).toBe(",");
    expect(filePreviewDelimiter({ name: "a.tsv", mimeType: "application/unknown" })).toBe("\t");
  });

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
  });
  it.each([
    ["inside the header", "Name;Role", ["Name;Role"]],
    [
      "inside the second record with a semicolon header",
      "Name;Role;Team\nDoe",
      ["Name", "Role", "Team"],
    ],
    ["inside the second record with a mixed header", "a;b;c,name\n1", ["a;b;c", "name"]],
    ["after the second record exceeds the header", "Name;Role;Team\nDoe;a;b;c", ["Name;Role;Team"]],
  ])("detects the delimiter when a CSV prefix ends %s", (_label, text, header) => {
    expect(parseDelimitedPreview(text, ",", { inputComplete: false }).rows[0]).toEqual(header);
  });
  it("keeps reading CSV records until one tells commas and semicolons apart", () => {
    expect(
      parseDelimitedPreview(
        "Name, full;Role\nDoe, Jane;Engineer\nRoe, Rick;Designer\nPrince;Artist\n",
        ",",
      ).rows,
    ).toEqual([
      ["Name, full", "Role"],
      ["Doe, Jane", "Engineer"],
      ["Roe, Rick", "Designer"],
      ["Prince", "Artist"],
    ]);
    expect(parseDelimitedPreview("a,b;c\n1,2;3\n4,5;6\n7,8", ",").rows.at(-1)).toEqual(["7", "8"]);
    expect(
      parseDelimitedPreview("Name, full;Role\nDoe, Jane;Engineer\nPrince;Artist", ",", {
        inputComplete: false,
      }).rows[0],
    ).toEqual(["Name", " full;Role"]);
  });
  describe.each([",", "\t"] as const)("with delimiter %j", (delimiter) => {
    it("preserves a final quoted empty record without requiring a line ending", () => {
      for (const ending of ["", "\n", "\r\n"]) {
        expect(parseDelimitedPreview(`name\r\nAlice\r\n""${ending}`, delimiter)).toEqual({
          rows: [["name"], ["Alice"], [""]],
          truncated: false,
        });
      }
      expect(parseDelimitedPreview('""', delimiter)).toEqual({
        rows: [[""]],
        truncated: false,
      });
    });
    it("does not invent records for empty input or a trailing line ending", () => {
      for (const prefix of ["", "\ufeff"]) {
        expect(parseDelimitedPreview(prefix, delimiter).rows).toEqual([]);
        expect(parseDelimitedPreview(`${prefix}name\r\n`, delimiter).rows).toEqual([["name"]]);
        expect(parseDelimitedPreview(`${prefix}""`, delimiter).rows).toEqual([[""]]);
      }
    });
    it("keeps a quoted empty record at the row limit", () => {
      const text = `${"name\n".repeat(99)}""`;
      const preview = parseDelimitedPreview(text, delimiter);
      expect(preview.rows).toHaveLength(100);
      expect(preview.rows.at(-1)).toEqual([""]);
      expect(preview.truncated).toBe(false);
      expect(parseDelimitedPreview(`${text}\nextra`, delimiter).truncated).toBe(true);
    });
    expect(parseDelimitedPreview("Name;Qty;Note\nTea;2\nCoffee;1;hot", ",").rows).toEqual([
      ["Name", "Qty", "Note"],
      ["Tea", "2"],
      ["Coffee", "1", "hot"],
    ]);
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
  describe.each([",", "\t"] as const)("Unicode cells with delimiter %j", (delimiter) => {
    it.each([false, true])("does not split surrogate pairs in quoted=%s cells", (quoted) => {
      const prefix = "x".repeat(1999);
      const value = `${prefix}😀tail`;
      const input = `${quoted ? `"${value}"` : value}${delimiter}next\nlast`;
      expect(parseDelimitedPreview(input, delimiter)).toEqual({
        rows: [[prefix, "next"], ["last"]],
        truncated: true,
      });
    });
    it("keeps pairs that fit and truncates later characters", () => {
      const value = `${"x".repeat(1998)}😀`;
      expect(parseDelimitedPreview(value, delimiter)).toEqual({
        rows: [[value]],
        truncated: false,
      });
      expect(parseDelimitedPreview(`${value}tail`, delimiter)).toEqual({
        rows: [[value]],
        truncated: true,
      });
    });
    it("keeps escaped quotes and BMP text at the same limit", () => {
      const prefix = "x".repeat(1999);
      expect(parseDelimitedPreview(`"${prefix}""tail"`, delimiter)).toEqual({
        rows: [[`${prefix}"`]],
        truncated: true,
      });
      expect(parseDelimitedPreview(`${prefix}éextra`, delimiter)).toEqual({
        rows: [[`${prefix}é`]],
        truncated: true,
      });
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
