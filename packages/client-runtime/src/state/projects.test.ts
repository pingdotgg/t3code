import { describe, expect, it } from "vite-plus/test";

import {
  hasUnrepresentableProjectPathWhitespace,
  inferProjectTitleFromPath,
  resolveFolderPickerInitialPath,
  resolveProjectPathForDispatch,
} from "./projects.ts";

describe("resolveProjectPathForDispatch", () => {
  it("collapses dot segments in a typed absolute path so the project is not named ..", () => {
    const path = resolveProjectPathForDispatch("/home/me/code/app/..", null, "Linux");
    expect(path).toBe("/home/me/code");
    expect(inferProjectTitleFromPath(path)).toBe("code");
    expect(resolveProjectPathForDispatch("/home/me/./code/../app/", "/workspace", "Linux")).toBe(
      "/home/me/app",
    );
    expect(resolveProjectPathForDispatch("C:\\Users\\me\\app\\..", null, "Win32")).toBe(
      "C:\\Users\\me",
    );
    expect(resolveProjectPathForDispatch("//server/share/app/..", null, "win32")).toBe(
      "//server/share",
    );
    expect(inferProjectTitleFromPath("//server/share")).toBe("share");
    expect(resolveProjectPathForDispatch("///home/me/../other", null, "Linux")).toBe("/home/other");
  });
});

describe("hasUnrepresentableProjectPathWhitespace", () => {
  it("rejects paths that would lose whitespace from the final folder name", () => {
    for (const path of [
      "/workspace/demo ",
      "/workspace/demo /",
      "/workspace/demo /child/..",
      "demo /.",
    ]) {
      expect(hasUnrepresentableProjectPathWhitespace(path, "Linux"), path).toBe(true);
    }
    expect(hasUnrepresentableProjectPathWhitespace("./demo /.", "Linux", "/workspace")).toBe(true);
  });

  it("allows a normal folder with a trailing slash and whitespace in a parent folder", () => {
    expect(hasUnrepresentableProjectPathWhitespace("/workspace/demo /child/", "Linux")).toBe(false);
  });
});

describe("resolveFolderPickerInitialPath", () => {
  it("preserves trailing spaces from loaded browse listings and unresolved relative or dot-collapsed paths", () => {
    expect(
      resolveFolderPickerInitialPath({
        query: "/workspace/project /",
        browseDirectoryPath: "/workspace/project /",
        browseParentPath: "/workspace/project ",
        platform: "Linux",
      }),
    ).toBe("/workspace/project ");
    expect(
      resolveFolderPickerInitialPath({
        query: "./project /",
        browseDirectoryPath: "./project /",
        browseParentPath: null,
        currentProjectCwd: "/workspace",
        platform: "Linux",
      }),
    ).toBe("/workspace/project ");
    expect(
      resolveFolderPickerInitialPath({
        query: "./",
        browseDirectoryPath: "./",
        browseParentPath: null,
        currentProjectCwd: "/workspace/project ",
        platform: "Linux",
      }),
    ).toBe("/workspace/project ");
    expect(
      resolveFolderPickerInitialPath({
        query: "/workspace/project /child/../",
        browseDirectoryPath: "/workspace/project /child/../",
        browseParentPath: null,
        platform: "Linux",
      }),
    ).toBe("/workspace/project ");
    expect(
      resolveFolderPickerInitialPath({
        query: "~/project /",
        browseDirectoryPath: "~/project /",
        browseParentPath: null,
        platform: "Linux",
      }),
    ).toBe("~/project ");
    expect(
      resolveFolderPickerInitialPath({
        query: "   ",
        browseDirectoryPath: "",
        browseParentPath: null,
        platform: "Linux",
      }),
    ).toBeUndefined();
  });
});
