import { describe, expect, it } from "vite-plus/test";
import { resolveAndroidNavigationStyle } from "./androidNavigationStyle";

describe("resolveAndroidNavigationStyle", () => {
  it("docks the bar by default, on every manufacturer", () => {
    expect(resolveAndroidNavigationStyle(undefined, false)).toBe("material");
  });

  it("keeps a saved choice and the floating preview flag", () => {
    expect(resolveAndroidNavigationStyle("one-ui", false)).toBe("one-ui");
    expect(resolveAndroidNavigationStyle("material", true)).toBe("material");
    expect(resolveAndroidNavigationStyle(undefined, true)).toBe("one-ui");
  });
});
