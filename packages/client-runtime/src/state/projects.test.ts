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
  it("swaps an untouched source default directory to the target default", () => {
    expect(
      adaptBrowseQueryForEnvironment({
        query: "/workspace/",
        sourcePlatform: "Linux",
        targetPlatform: "Linux",
        sourceInitialQuery: "/workspace/",
        targetInitialQuery: "/remote/",
        targetCwd: null,
      }),
    ).toBe("/remote/");
  });

  it("preserves user-typed POSIX paths across POSIX targets", () => {
    for (const query of ["/", "~/", "/workspace/foo"]) {
      expect(
        adaptBrowseQueryForEnvironment({
          query,
          sourcePlatform: "Linux",
          targetPlatform: "Darwin",
          sourceInitialQuery: "/workspace/",
          targetInitialQuery: "/remote/",
          targetCwd: null,
        }),
        query,
      ).toBe(query);
    }
  });

  it("falls back across incompatible Windows and POSIX absolute paths", () => {
    for (const query of ["/", "/Users/me/"]) {
      expect(
        adaptBrowseQueryForEnvironment({
          query,
          sourcePlatform: "Linux",
          targetPlatform: "Win32",
          targetInitialQuery: "C:\\dev\\",
          targetCwd: null,
        }),
        query,
      ).toBe("C:\\dev\\");
    }
    for (const query of ["C:\\dev\\", "D:", "\\\\srv\\share\\"]) {
      expect(
        adaptBrowseQueryForEnvironment({
          query,
          sourcePlatform: "Win32",
          targetPlatform: "Linux",
          targetInitialQuery: "/remote/",
          targetCwd: null,
        }),
        query,
      ).toBe("/remote/");
    }
  });

  it("keeps forward-slash UNC paths on Windows and avoids collapsing them on Linux", () => {
    expect(
      adaptBrowseQueryForEnvironment({
        query: "//srv/share/repo/",
        sourcePlatform: "Linux",
        targetPlatform: "Win32",
        targetInitialQuery: "C:\\dev\\",
        targetCwd: null,
      }),
    ).toBe("//srv/share/repo/");
    expect(
      adaptBrowseQueryForEnvironment({
        query: "//srv/share/repo/",
        sourcePlatform: "Win32",
        targetPlatform: "Linux",
        targetInitialQuery: "/remote/",
        targetCwd: null,
      }),
    ).toBe("/remote/");
  });

  it("handles relative paths based on target cwd and source platform", () => {
    expect(
      adaptBrowseQueryForEnvironment({
        query: "./app/",
        sourcePlatform: "Linux",
        targetPlatform: "Linux",
        targetInitialQuery: "/remote/",
        targetCwd: null,
      }),
    ).toBe("/remote/");
    expect(
      adaptBrowseQueryForEnvironment({
        query: "./app/",
        sourcePlatform: "Linux",
        targetPlatform: "Linux",
        targetInitialQuery: "/remote/",
        targetCwd: "/work",
      }),
    ).toBe("./app/");
    expect(
      adaptBrowseQueryForEnvironment({
        query: ".\\app\\",
        sourcePlatform: "Win32",
        targetPlatform: "Linux",
        targetInitialQuery: "/remote/",
        targetCwd: "/work",
      }),
    ).toBe("./app/");
    expect(
      adaptBrowseQueryForEnvironment({
        query: ".\\app\\",
        sourcePlatform: "Linux",
        targetPlatform: "Linux",
        targetInitialQuery: "/remote/",
        targetCwd: "/work",
      }),
    ).toBe(".\\app\\");
    expect(
      adaptBrowseQueryForEnvironment({
        query: "./app\\sub",
        sourcePlatform: "Win32",
        targetPlatform: "Linux",
        targetInitialQuery: "/remote/",
        targetCwd: "/work",
      }),
    ).toBe("./app/sub");
    expect(
      adaptBrowseQueryForEnvironment({
        query: "./app\\sub",
        sourcePlatform: "Linux",
        targetPlatform: "Linux",
        targetInitialQuery: "/remote/",
        targetCwd: "/work",
      }),
    ).toBe("./app\\sub");
  });

  it("normalizes Windows home-relative slashes and rejects invalid relative defaults", () => {
    expect(
      adaptBrowseQueryForEnvironment({
        query: "~/app\\sub",
        sourcePlatform: "Win32",
        targetPlatform: "Linux",
        targetInitialQuery: "/remote/",
        targetCwd: null,
      }),
    ).toBe("~/app/sub");
    expect(
      adaptBrowseQueryForEnvironment({
        query: "C:\\dev\\",
        sourcePlatform: "Win32",
        targetPlatform: "Linux",
        targetInitialQuery: "./rel/",
        targetCwd: null,
      }),
    ).toBe("~/");
  });
});
