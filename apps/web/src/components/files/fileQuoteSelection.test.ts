import { expect, it, vi } from "vite-plus/test";
import { editorSpan } from "./fileQuoteSelection";

it("quotes exact bytes backwards through a CRLF and comments only on touched lines", () => {
  const text = "before\r\nsecret price + price\r\nafter";
  const comment = vi.fn();
  const result = editorSpan(
    [{ start: { line: 2, character: 0 }, end: { line: 1, character: 15 } }],
    text,
    comment,
  )!;
  expect(text.slice(result.start, result.end)).toBe("price\r\n");
  expect(result.line).toBe(2);
  expect(comment).not.toHaveBeenCalled();
  result.lineComment!();
  expect(comment).toHaveBeenCalledWith(2, 2);
});
it("does not quote the private gap between disjoint selections", () => {
  const part = (character: number) => ({
    start: { line: 0, character },
    end: { line: 0, character: character + 1 },
  });
  expect(editorSpan([part(0), part(8)], "aSECRET b", vi.fn())).toBeUndefined();
});
