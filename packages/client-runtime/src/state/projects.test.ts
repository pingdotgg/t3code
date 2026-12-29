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
    {
      query: "/srv/app",
      sourcePlatform: "Linux",
      targetPlatform: "Win32",
      targetInitialQuery: "C:\\work\\",
      expected: "C:\\work\\",
    },
    {
      query: "//server/share/repo/",
      sourcePlatform: "Win32",
      targetPlatform: "win32",
      targetInitialQuery: "C:\\work\\",
      expected: "//server/share/repo/",
    },
    {
      query: "///srv/app",
      sourcePlatform: "Linux",
      targetPlatform: "Win32",
      targetInitialQuery: "C:\\work\\",
      expected: "C:\\work\\",
    },
    {
      query: "C:\\work\\app",
      sourcePlatform: "Win32",
      targetPlatform: "Linux",
      targetInitialQuery: "~/",
      expected: "~/",
    },
    {
      query: "//server/share/repo/",
      sourcePlatform: "Win32",
      targetPlatform: "Linux",
      targetInitialQuery: "/remote/",
      expected: "/remote/",
    },
    {
      query: "//srv/app",
      sourcePlatform: "Linux",
      targetPlatform: "Linux",
      targetInitialQuery: "/remote/",
      expected: "//srv/app",
    },
    {
      query: ".\\sub\\app",
      sourcePlatform: "Win32",
      targetPlatform: "Linux",
      targetInitialQuery: "~/",
      expected: "./sub/app",
    },
    {
      query: ".\\foo",
      sourcePlatform: "Linux",
      targetPlatform: "Linux",
      targetInitialQuery: "~/",
      expected: ".\\foo",
    },
    {
      query: "~/apps",
      sourcePlatform: "Linux",
      targetPlatform: "Win32",
      targetInitialQuery: "C:\\work\\",
      expected: "~/apps",
    },
    {
      query: "/srv",
      sourcePlatform: "Linux",
      targetPlatform: "Win32",
      targetInitialQuery: "",
      expected: "~/",
    },
  ])(
    "adapts $query from $sourcePlatform for $targetPlatform",
    ({ query, sourcePlatform, targetPlatform, targetInitialQuery, expected }) => {
      expect(
        adaptBrowseQueryForEnvironment({
          query,
          sourcePlatform,
          targetPlatform,
          targetInitialQuery,
        }),
      ).toBe(expected);
    },
  );
});
