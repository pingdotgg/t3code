import { assert, describe, expect, it } from "vite-plus/test";

import { basenameOfPath, resolvePierreIconForEntry, DUME_PIERRE_ICONS } from "./pierre-icons";

const iconEntryName = (entry: string | { readonly name: string }) =>
  typeof entry === "string" ? entry : entry.name;

describe("Pierre file icons", () => {
  it("ships every custom icon referenced by the extended resolver", () => {
    const customIconNames = new Set(
      [
        ...Object.values(DUME_PIERRE_ICONS.byFileName),
        ...Object.values(DUME_PIERRE_ICONS.byFileExtension),
      ]
        .map(iconEntryName)
        .filter((name) => name.startsWith("dume-")),
    );
    for (const iconName of customIconNames) {
      assert.include(DUME_PIERRE_ICONS.spriteSheet, `id="${iconName}"`);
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

  it("preserves literal backslashes in POSIX paths", () => {
    expect(basenameOfPath("src/a\\package.json")).toBe("a\\package.json");
    expect(resolvePierreIconForEntry("/tmp/dir/a\\package.json", "file")?.name).toBe(
      "file-tree-builtin-json",
    );
  });
});
