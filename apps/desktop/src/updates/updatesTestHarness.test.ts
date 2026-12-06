import { describe, expect, it } from "vite-plus/test";

import { pathHasFileName } from "./updatesTestHarness.ts";

describe("pathHasFileName", () => {
  it("matches filenames separated by POSIX or Windows path separators", () => {
    expect(pathHasFileName("/a/b/desktop-quiet-relaunch.json", "desktop-quiet-relaunch.json")).toBe(
      true,
    );
    expect(
      pathHasFileName("C:\\Users\\x\\desktop-quiet-relaunch.json", "desktop-quiet-relaunch.json"),
    ).toBe(true);
  });

  it("does not match filenames that only share a suffix", () => {
    expect(
      pathHasFileName("C:\\x\\not-desktop-quiet-relaunch.json", "desktop-quiet-relaunch.json"),
    ).toBe(false);
  });
});
