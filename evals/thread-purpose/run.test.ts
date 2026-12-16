import { expect, it } from "vite-plus/test";
import { passes } from "./grade.ts";

it("requires a strict majority of successful decisions", () => {
  expect(passes([true, true, false])).toBe(true);
  expect(passes([false, true])).toBe(false);
  expect(passes([])).toBe(false);
});
