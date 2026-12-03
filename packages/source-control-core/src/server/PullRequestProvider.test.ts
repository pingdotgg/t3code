import { describe, expect, it } from "vite-plus/test";
import { tailLogLines } from "./PullRequestProvider.ts";

describe("tailLogLines", () => {
  it("does not split a surrogate pair at the character cap", () => {
    const { log, truncated } = tailLogLines(`🚀${"x".repeat(31_999)}\n`, 30);
    expect(log.isWellFormed()).toBe(true);
    expect(log === "x".repeat(31_999)).toBe(true);
    expect(truncated).toBe(true);
  });
});
