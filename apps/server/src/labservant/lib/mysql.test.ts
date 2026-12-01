import { describe, expect, it } from "@effect/vitest";

import { identifier, parseRows, unescapeField } from "./mysql.ts";

describe("mysql batch output", () => {
  it("unescapes mysql batch output", () => {
    expect(unescapeField("CREATE TABLE `a` (\\n  `b` int\\n)")).toBe(
      "CREATE TABLE `a` (\n  `b` int\n)",
    );
    expect(unescapeField("NULL")).toBeNull();
    expect(parseRows("1\ttab\\there\n2\tNULL\n")).toEqual([
      ["1", "tab\there"],
      ["2", null],
    ]);
  });

  it("quotes only plain identifiers", () => {
    expect(identifier("lsm_delft_0123456789")).toBe("`lsm_delft_0123456789`");
    expect(() => identifier("a`; DROP DATABASE x")).toThrow();
  });
});
