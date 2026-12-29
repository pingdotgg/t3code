import { describe, expect, it } from "vite-plus/test";

import {
  adaptBrowseQueryForEnvironment,
  hasUnrepresentableProjectPathWhitespace,
  inferProjectTitleFromPath,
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

describe("adaptBrowseQueryForEnvironment", () => {
  it.each([
    ["/srv/app", "Linux", "Win32", false, "C:\\work\\", "C:\\work\\"],
    ["C:\\work\\app", "Win32", "Linux", false, "/srv/", "/srv/"],
    ["//server/share/repo/", "Win32", "Linux", false, "/srv/", "/srv/"],
    ["//server/share/repo/", "Win32", "Win32", false, "C:\\work\\", "//server/share/repo/"],
    ["./app/", "Linux", "Linux", false, "/srv/", "/srv/"],
    [".\\sub\\app", "Win32", "Linux", true, "/srv/", "./sub/app"],
    ["~/apps", "Linux", "Win32", false, "C:\\work\\", "~/apps"],
  ])(
    "turns %s from %s into a path %s can browse (cwd: %s)",
    (query, sourcePlatform, targetPlatform, targetHasCwd, targetInitialQuery, expected) => {
      expect(
        adaptBrowseQueryForEnvironment({
          query,
          sourcePlatform,
          targetPlatform,
          targetInitialQuery,
          targetHasCwd,
        }),
      ).toBe(expected);
    },
  );
});
