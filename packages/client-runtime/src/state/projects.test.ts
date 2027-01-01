import { describe, expect, it } from "vite-plus/test";

import {
  adaptBrowseQueryForEnvironment,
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

  it("rejects Windows paths whose folder name ends in whitespace Windows keeps", () => {
    for (const path of [
      "C:\\Users\\me\\inbox\u3000",
      "C:\\Users\\me\\inbox\u3000\\",
      "C:\\Users\\me\\inbox\u3000\\child\\..",
      "inbox\u3000\\.",
      "C:\\Users\\me\\inbox \\",
    ]) {
      expect(hasUnrepresentableProjectPathWhitespace(path, "Win32"), path).toBe(true);
    }
  });

  it("allows a normal folder with a trailing slash and whitespace in a parent folder", () => {
    expect(hasUnrepresentableProjectPathWhitespace("/workspace/demo /child/", "Linux")).toBe(false);
    expect(hasUnrepresentableProjectPathWhitespace("C:\\demo\u3000\\child\\", "Win32")).toBe(false);
  });
});

describe("resolveFolderPickerInitialPath", () => {
  it.each([
    ["/workspace/demo /", "/workspace/demo "],
    ["./demo /", undefined],
  ])("keeps the space that ends the folder name in %j", (browseDirectoryPath, parentPath) => {
    expect(
      resolveFolderPickerInitialPath({
        browseDirectoryPath,
        browseParentPath: parentPath,
        currentProjectCwd: "/workspace",
        platform: "Linux",
      }),
    ).toBe("/workspace/demo ");
  });
});

describe("adaptBrowseQueryForEnvironment", () => {
  it.each([
    { from: "Linux", to: "Darwin", query: "/srv/app", expected: "/srv/app" },
    { from: "Linux", to: "Darwin", query: "/default/", untouched: true, expected: "/target/" },
    { from: "Linux", to: "Win32", query: "/srv/app", expected: "C:\\target\\" },
    { from: "Win32", to: "Linux", query: "C:\\dev\\", expected: "/target/" },
    { from: "Win32", to: "Linux", query: "//srv/share/", expected: "/target/" },
    { from: "Win32", to: "Linux", query: "~/app\\sub", expected: "~/app/sub" },
    { from: "Linux", to: "Linux", query: "./app", expected: "/target/" },
    { from: "Linux", to: "Linux", query: "./app", targetCwd: "/work", expected: "./app" },
  ])("$from to $to: $query becomes $expected", ({ from, to, query, expected, ...rest }) => {
    expect(
      adaptBrowseQueryForEnvironment({
        query,
        sourcePlatform: from,
        targetPlatform: to,
        sourceInitialQuery: rest.untouched ? query : undefined,
        targetInitialQuery: to === "Win32" ? "C:\\target\\" : "/target/",
        targetCwd: rest.targetCwd ?? null,
      }),
    ).toBe(expected);
  });
});
