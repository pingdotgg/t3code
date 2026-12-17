import { expect, it } from "vite-plus/test";

import { graphemePrefix } from "./graphemePrefix.ts";

it("cuts plain text but never separates CRLF, combining sequences or emoji", () => {
  expect(graphemePrefix("hello", 3)).toBe("hel");
  expect(graphemePrefix("x\r\nnext", 2)).toBe("x");
  expect(graphemePrefix("xe\u0301nd", 2)).toBe("x");
  expect(graphemePrefix("x👩‍💻y", 3)).toBe("x");
});
