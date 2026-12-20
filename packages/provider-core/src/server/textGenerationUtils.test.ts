import { describe, expect, it } from "vite-plus/test";

import { resolveTerminalRedraws, sanitizeThreadTitle } from "./textGenerationUtils.ts";

describe("sanitizeThreadTitle", () => {
  it.each([{ raw: '"Fix login redirect"', expected: "Fix login redirect" }])(
    "unwraps only a quote pair around the whole title: $raw",
    ({ raw, expected }) => {
      expect(sanitizeThreadTitle(raw)).toBe(expected);
    },
  );

  it("does not split a flag at the truncation point", () => {
    const prefix = "a".repeat(115);
    expect(sanitizeThreadTitle(`${prefix}🇺🇸 and more words`)).toBe(`${prefix}...`);
  });
});

describe("resolveTerminalRedraws", () => {
  it("keeps the last redraw on each line and leaves CRLF line ends alone", () => {
    expect(resolveTerminalRedraws("Starting\r\nWorking 1s\rWorking 2s\rdone\r\n")).toBe(
      "Starting\ndone\n",
    );
  });

  it("handles a long carriage-return run in linear time", () => {
    const output = `Working${"\r".repeat(200_000)}model unavailable`;
    expect(resolveTerminalRedraws(output)).toBe("model unavailable");
  });
});
