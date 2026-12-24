import { describe, expect, it } from "vite-plus/test";

import { distinctFolderNames, resolveTrackedFolderInput } from "./projectFolders.ts";

describe("resolveTrackedFolderInput", () => {
  it.each([
    [
      "an absolute path that is not listed",
      { query: "/srv/repos/tools/", listedDirectoryPath: null, exactEntryPath: null },
      { path: "/srv/repos/tools", name: "tools" },
    ],
    [
      "a listed directory, which resolves the home prefix",
      { query: "~/code/", listedDirectoryPath: "/home/me/code", exactEntryPath: null },
      { path: "/home/me/code", name: "code" },
    ],
    [
      "an exact entry of the listed directory",
      {
        query: "~/code/tools",
        listedDirectoryPath: "/home/me/code",
        exactEntryPath: "/home/me/code/tools",
      },
      { path: "/home/me/code/tools", name: "tools" },
    ],
  ])("resolves %s", (_label, input, expected) => {
    expect(resolveTrackedFolderInput({ platform: "linux", ...input })).toEqual(expected);
  });
});

it("tells folders of the same name apart by the nearest parent that differs", () => {
  expect(
    distinctFolderNames([
      "/Users/me/work/app",
      "/Users/me/archive/app/",
      "/srv/a/deep/copy/app",
      "/srv/b/deep/copy/app",
      "/Users/me/site",
    ]),
  ).toEqual(["work/app", "archive/app", "a/…/app", "b/…/app", "site"]);
});
