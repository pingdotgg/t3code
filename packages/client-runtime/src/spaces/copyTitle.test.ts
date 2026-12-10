import { describe, expect, it } from "vite-plus/test";

import { copyTitle } from "./copyTitle.ts";

const build = (base: string) => `${base} (copy)`;

describe("copyTitle", () => {
  it("keeps a title that fits", () => {
    expect(copyTitle("Plan", build, 512)).toBe("Plan (copy)");
  });

  it("cuts the original, never the suffix, by whole characters", () => {
    const title = copyTitle("😀".repeat(200), build, 100);
    expect(title.endsWith(" (copy)")).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(title)).byteLength).toBeLessThanOrEqual(100);
    expect(title).not.toContain("�");
  });

  it("counts escaped characters", () => {
    const title = copyTitle('"'.repeat(300), build, 512);
    expect(new TextEncoder().encode(JSON.stringify(title)).byteLength).toBeLessThanOrEqual(512);
  });
});
