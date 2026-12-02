import { describe, expect, it } from "vite-plus/test";
import {
  delimitedColumnKinds,
  createCsvPreviewDetector,
  filePreviewDelimiter,
  parseDelimitedPreview,
} from "./delimitedPreview.ts";

describe("delimited file previews", () => {
  it("falls back to the file name under generic MIME types", () => {
    expect(filePreviewDelimiter({ name: "a.csv", mimeType: "binary/octet-stream" })).toBe(",");
    expect(filePreviewDelimiter({ name: "a.tsv", mimeType: "application/unknown" })).toBe("\t");
  });

  it("classifies number, date and text columns from body cells", () => {
    expect(
      delimitedColumnKinds(
        [
          ["2026-09-20", "codex", "1,204,881", "$18.42", "", "12"],
          ["2026-09-21T10:00:00Z", "claude", "640210", "-4.5%", "", "n/a"],
        ],
        6,
      ),
    ).toEqual(["date", "text", "number", "number", "text", "text"]);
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
  it("detects the delimiter immediately after a record-start closing quote", () => {
    const sample = 'head;other,notes\r\n"first;value\r\nwith ""quotes""";last,more\r\n';
    expect(parseDelimitedPreview(sample, ",")).toEqual({
      rows: [
        ["head", "other,notes"],
        ['first;value\r\nwith "quotes"', "last,more"],
      ],
      truncated: false,
    });

    const splitAt = sample.indexOf(";last");
    const detector = createCsvPreviewDetector();
    expect(detector.push(sample.slice(0, splitAt))).toBeUndefined();
    expect(detector.push(sample.slice(splitAt))).toBe(";");

    const doubledQuoteSplit = createCsvPreviewDetector();
    const quoteSplitAt = sample.indexOf('""quotes') + 1;
    expect(doubledQuoteSplit.push(sample.slice(0, quoteSplitAt))).toBeUndefined();
    expect(doubledQuoteSplit.push(sample.slice(quoteSplitAt))).toBe(";");

    expect(parseDelimitedPreview('head,other;notes\nfoo;"bar";baz,qux\n', ",").rows).toEqual([
      ["head", "other;notes"],
      ['foo;"bar";baz', "qux"],
    ]);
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
