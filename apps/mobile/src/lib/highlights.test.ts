import { codeToTokens } from "@pierre/highlights";
import { pierreDark, pierreLight } from "@pierre/highlights/themes";
import { describe, expect, it, vi } from "vite-plus/test";
import { highlightCode, tokenizeCode } from "./highlights";

vi.mock("react-native-nitro-modules", async () => {
  const { createWasmHighlightsModule } = await import("./highlights.testing");
  const highlights = createWasmHighlightsModule();
  return { NitroModules: { hasHybridObject: () => true, createHybridObject: () => highlights } };
});

describe("highlightCode", () => {
  it("produces @pierre/highlights' own tokens and colors", () => {
    const code = [
      "/** 🎉 docs\r",
      " */",
      "export const greet = (name: string) => <b title={`hi ${name}`}>é</b>;",
      "const multi = `first",
      "second`; // done",
      "",
    ].join("\n");
    const markdown = "*text* and **bold** [Example](https://example.com/foo(test)bar)";

    for (const [lang, source] of [
      ["tsx", code],
      ["markdown", markdown],
    ] as const) {
      for (const [scheme, theme] of [
        ["light", pierreLight],
        ["dark", pierreDark],
      ] as const) {
        const expected = codeToTokens(source, { lang, theme }).tokens.map((line) =>
          line.map((token) => ({
            content: token.content,
            color: token.color ?? null,
            fontStyle: token.fontStyle ?? null,
          })),
        );
        expect(highlightCode(source, lang, scheme)).toEqual(expected);
      }
    }
  });
});

it("normalizes only requested lines from full-source records, including CRLF and a long comment opener", () => {
  const code = `const first = 1;\r\n${" ".repeat(1_001)}/*\r\ninside\r\n*/\r\nconst last = 2;`;
  const source = tokenizeCode(code, "typescript");
  expect(source.byteLength).toBeGreaterThan(0);
  for (let line = 0; line < 5; line++) {
    expect(source.highlightLine(line, "dark")).toEqual(
      highlightCode(code, "typescript", "dark")[line],
    );
  }
  expect(source.highlightLine(2, "dark")?.[0]?.color).toBe("#737373");
  expect(source.highlightLine(100, "dark")).toBeUndefined();
});
