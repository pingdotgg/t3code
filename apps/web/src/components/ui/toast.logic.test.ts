import { describe, expect, it } from "vite-plus/test";

import { isLongErrorToastDescription } from "./toast.logic";

describe("isLongErrorToastDescription", () => {
  it("only marks long string descriptions of error toasts", () => {
    const long = "x".repeat(180);
    expect(isLongErrorToastDescription("error", long)).toBe(true);
    expect(isLongErrorToastDescription("error", long.slice(1))).toBe(false);
    expect(isLongErrorToastDescription("warning", long)).toBe(false);
    expect(isLongErrorToastDescription("error", undefined)).toBe(false);
  });
});
