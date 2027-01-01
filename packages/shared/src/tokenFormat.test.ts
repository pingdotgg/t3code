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

  it("rounds halfway values up in every unit", () => {
    expect(
      [2_665, 2_675, 10_350, 100_500, 10_350_000, 999_500, -10_350].map((n) => formatTokens(n)),
    ).toEqual(["2.67K", "2.68K", "10.4K", "101K", "10.4M", "1M", "-10.4K"]);
  });

  it("formats numbers using the provided locale", () => {
    expect(formatTokens(45_600, "de")).toBe("45,6K");
    expect(formatTokens(12_500, "de")).toBe("12,5K");
    expect(formatTokens(999, "de")).toBe("999");
  });
});
