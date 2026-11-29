import { describe, expect, it } from "vite-plus/test";

import { truncate, utf8ByteLength } from "./String.ts";

describe("truncate", () => {
  it("cuts by Unicode code point so emoji stay whole", () => {
    expect(truncate("👍👍👍", 5)).toBe("👍👍👍");
    expect(truncate("👍👍👍👍", 3)).toBe("👍👍👍...");
  });

  it("trims before measuring", () => {
    expect(truncate("  hello  ", 5)).toBe("hello");
  });
});

describe("utf8ByteLength", () => {
  it.each([
    ["", 0],
    ["ASCII", 5],
    ["\u007f", 1],
    ["\u0080", 2],
    ["\u07ff", 2],
    ["\u0800", 3],
    ["\uffff", 3],
    ["\u{10000}", 4],
    ["\u{10ffff}", 4],
    ["é", 2],
    ["日本語", 9],
    ["🚀", 4],
    ["a🚀日", 8],
    ["\ud800", 3],
    ["\udc00", 3],
    ["\ud800a\udc00", 7],
  ])("measures %j as %i UTF-8 octets", (value, bytes) => {
    expect(utf8ByteLength(value)).toBe(bytes);
  });
});
