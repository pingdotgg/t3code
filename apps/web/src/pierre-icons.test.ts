import { assert, describe, expect, it } from "vite-plus/test";

import { basenameOfPath, resolvePierreIconForEntry, T3_PIERRE_ICONS } from "./pierre-icons";

describe("Pierre file icons", () => {
  it("ships every custom icon referenced by the extended resolver", () => {
    const customIconNames = new Set(
      [
        ...Object.values(T3_PIERRE_ICONS.byFileName),
        ...Object.values(T3_PIERRE_ICONS.byFileExtension),
      ].filter((name) => name.startsWith("t3-")),
    );
    for (const iconName of customIconNames) {
      assert.include(T3_PIERRE_ICONS.spriteSheet, `id="${iconName}"`);
    }
  });

  it.each([
    ["C:\\repo\\.gitignore", "/repo/.gitignore", "file-tree-builtin-git"],
    ["C:\\repo\\package.json", "/repo/package.json", "file-tree-builtin-npm"],
    ["\\\\server\\share\\Dockerfile", "/repo/Dockerfile", "file-tree-builtin-docker"],
    ["src\\config\\.prettierrc.json", "src/config/.prettierrc.json", "file-tree-builtin-prettier"],
  ])(
    "resolves Windows path %s to the same icon as POSIX path %s",
    (windowsPath, posixPath, expectedIcon) => {
      expect(resolvePierreIconForEntry(windowsPath, "file")).toEqual(
        resolvePierreIconForEntry(posixPath, "file"),
      );
      expect(resolvePierreIconForEntry(windowsPath, "file")?.name).toBe(expectedIcon);
    },
  );

  it("preserves literal backslashes in POSIX absolute paths", () => {
    expect(basenameOfPath("C:\\repo\\.gitignore")).toBe(".gitignore");
    expect(basenameOfPath("\\\\server\\share\\Dockerfile")).toBe("Dockerfile");
    expect(basenameOfPath("/tmp/dir/a\\package.json")).toBe("a\\package.json");
    expect(resolvePierreIconForEntry("/tmp/dir/a\\package.json", "file")?.name).toBe(
      "file-tree-builtin-json",
    );
  });
});
