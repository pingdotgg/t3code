import { createFileTreeIconResolver } from "@pierre/trees";
import { assert, describe, expect, it } from "vite-plus/test";

import { basenameOfPath, resolvePierreIconForEntry, T3_PIERRE_ICONS } from "./pierre-icons";

const iconEntryName = (entry: string | { readonly name: string }) =>
  typeof entry === "string" ? entry : entry.name;

describe("Pierre file icons", () => {
  it("ships every custom icon referenced by the extended resolver", () => {
    const customIconNames = new Set(
      [
        ...Object.values(T3_PIERRE_ICONS.byFileName),
        ...Object.values(T3_PIERRE_ICONS.byFileExtension),
      ]
        .map(iconEntryName)
        .filter((name) => name.startsWith("t3-")),
    );
    for (const iconName of customIconNames) {
      assert.include(T3_PIERRE_ICONS.spriteSheet, `id="${iconName}"`);
    }
  });

  it("preserves color tokens on every built-in icon remap", () => {
    const treeResolver = createFileTreeIconResolver(T3_PIERRE_ICONS);
    const builtInEntries: ReadonlyArray<readonly [path: string, expectedName: string]> = [
      ...Object.entries(T3_PIERRE_ICONS.byFileName).map(
        ([fileName, entry]) => [fileName, iconEntryName(entry)] as const,
      ),
      ...Object.entries(T3_PIERRE_ICONS.byFileExtension).map(
        ([extension, entry]) => [`sample.${extension}`, iconEntryName(entry)] as const,
      ),
    ].filter(([, name]) => name.startsWith("file-tree-builtin-"));

    assert.isNotEmpty(builtInEntries);
    for (const [path, expectedName] of builtInEntries) {
      const expectedToken = expectedName.slice("file-tree-builtin-".length);
      assert.deepInclude(resolvePierreIconForEntry(path, "file"), {
        name: expectedName,
        token: expectedToken,
      });
      assert.deepInclude(treeResolver.resolveIcon("file-tree-icon-file", path), {
        name: expectedName,
        token: expectedToken,
      });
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
