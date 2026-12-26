import { describe, expect, it } from "vite-plus/test";
import { formatTokens } from "./tokenFormat.ts";

describe("formatTokens", () => {
  it("formats integers and compact units in the default en-US locale", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(-0)).toBe("0");
    expect(formatTokens(999)).toBe("999");
    expect(formatTokens(1_200)).toBe("1.2K");
    expect(formatTokens(1_234)).toBe("1.23K");
    expect(formatTokens(45_600)).toBe("45.6K");
    expect(formatTokens(999_999)).toBe("1M");
    expect(formatTokens(1_500_000)).toBe("1.5M");
  });

  it("formats numbers using the provided locale", () => {
    expect(formatTokens(45_600, "de")).toBe("45,6K");
    expect(formatTokens(12_500, "de")).toBe("12,5K");
    expect(formatTokens(999, "de")).toBe("999");
  });
});
