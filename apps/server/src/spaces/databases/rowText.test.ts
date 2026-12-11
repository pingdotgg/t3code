import { describe, expect, it } from "@effect/vitest";
import { type RowTextProperty, rowPropertyLines } from "./rowText.ts";

const prop = (
  id: string,
  name: string,
  type: RowTextProperty["type"],
  options: RowTextProperty["options"] = [],
): RowTextProperty => ({ id, name, type, options });
const opts = [
  { option_id: "o1", name: "High" },
  { option_id: "o2", name: "Bug" },
  { option_id: "o3", name: "UI" },
];

describe("rowPropertyLines", () => {
  it("formats every property type and skips title, buttons and empty values", () => {
    const properties = [
      prop("t", "Name", "title"),
      prop("b", "Run", "agent_button"),
      prop("txt", "Note", "text"),
      prop("n", "Points", "number"),
      prop("s", "Priority", "select", opts),
      prop("st", "Status", "status", opts),
      prop("m", "Tags", "multi_select", opts),
      prop("d", "Due", "date"),
      prop("d2", "Span", "date"),
      prop("c", "Done", "checkbox"),
      prop("c2", "Blocked", "checkbox"),
      prop("u", "Link", "url"),
      prop("e", "Mail", "email"),
      prop("p", "Phone", "phone"),
      prop("r", "Parent", "relation"),
      prop("f", "Files", "files"),
      prop("ct", "Created", "created_time"),
      prop("lt", "Edited", "last_edited_time"),
      prop("id", "Ticket", "unique_id"),
      prop("id2", "Plain id", "unique_id"),
      prop("fx", "Calc", "formula"),
      prop("fd", "Calc date", "formula"),
      prop("fa", "Calc list", "formula"),
      prop("ro", "Rollup", "rollup"),
      prop("empty", "Empty", "text"),
    ];
    const lines = rowPropertyLines({
      properties,
      related: { page1: { title: "Parent task" } },
      cells: {
        t: "ignored",
        txt: [
          { text: "Line one\nline", marks: [] },
          { text: " two", marks: [] },
        ],
        n: 3.5,
        s: "o1",
        st: "o3",
        m: ["o2", "o3", "missing"],
        d: { start: "2026-01-02" },
        d2: { start: "2026-01-02", end: "2026-01-05" },
        c: true,
        c2: false,
        u: "https://example.com",
        e: "a@b.co",
        p: "123",
        r: ["page1", "page2"],
        f: [{ name: "a.png", assetId: "x" }],
        ct: "2026-01-01T00:00:00.000Z",
        lt: "2026-01-03T00:00:00.000Z",
        id: { number: 7, prefix: "BUG" },
        id2: { number: 8 },
        fx: { type: "string", value: "ok" },
        fd: { type: "date", value: { start: "2026-02-01" } },
        fa: { type: "array", value: [] },
        ro: { type: "number", value: 12 },
        empty: [],
      },
    });
    expect(lines).toEqual([
      "- Note: Line one line two",
      "- Points: 3.5",
      "- Priority: High",
      "- Status: UI",
      "- Tags: Bug, UI",
      "- Due: 2026-01-02",
      "- Span: 2026-01-02 → 2026-01-05",
      "- Done: Yes",
      "- Blocked: No",
      "- Link: https://example.com",
      "- Mail: a@b.co",
      "- Phone: 123",
      "- Parent: Parent task, page2",
      "- Files: a.png",
      "- Created: 2026-01-01T00:00:00.000Z",
      "- Edited: 2026-01-03T00:00:00.000Z",
      "- Ticket: BUG-7",
      "- Plain id: 8",
      "- Calc: ok",
      "- Calc date: 2026-02-01",
      "- Rollup: 12",
    ]);
  });

  it("clips values, limits lines and bounds the total", () => {
    const many = Array.from({ length: 40 }, (_, i) => prop(`p${i}`, `P${i}`, "url"));
    const cells = Object.fromEntries(many.map((p) => [p.id, "x".repeat(50)]));
    expect(rowPropertyLines({ properties: many, cells, related: {} })).toHaveLength(30);

    const long = rowPropertyLines({
      properties: [prop("a", "A", "url")],
      cells: { a: "y".repeat(500) },
      related: {},
    });
    expect(long[0]).toBe(`- A: ${"y".repeat(300)}`);

    const wide = Array.from({ length: 20 }, (_, i) => prop(`w${i}`, `W${i}`, "url"));
    const heavy = rowPropertyLines({
      properties: wide,
      cells: Object.fromEntries(wide.map((p) => [p.id, "z".repeat(300)])),
      related: {},
    });
    expect(heavy.length).toBeLessThan(14);
    expect(heavy.join("\n").length).toBeLessThanOrEqual(4000 + heavy.length);
  });
});
