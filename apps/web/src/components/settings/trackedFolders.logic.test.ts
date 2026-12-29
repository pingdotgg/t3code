import { describe, expect, it } from "vite-plus/test";

import { resolveTrackedFolderInput } from "./trackedFolders.logic";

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
    [
      "a relative path to a folder whose name ends in a space as an error, not its sibling",
      { query: "../demo /./", listedDirectoryPath: "/srv/demo ", exactEntryPath: null },
      "ends-in-whitespace",
    ],
    [
      "an absolute path ending in a space as an error, not its sibling",
      { query: "/srv/demo ", listedDirectoryPath: null, exactEntryPath: null },
      "ends-in-whitespace",
    ],
    [
      "an absolute path with leading and trailing spaces as an error",
      { query: " /srv/demo ", listedDirectoryPath: null, exactEntryPath: null },
      "ends-in-whitespace",
    ],
    [
      "pure whitespace as empty input",
      { query: "   ", listedDirectoryPath: null, exactEntryPath: null },
      null,
    ],
    [
      "a normal absolute path",
      { query: "/srv/demo", listedDirectoryPath: null, exactEntryPath: null },
      { path: "/srv/demo", name: "demo" },
    ],
  ])("resolves %s", (_label, input, expected) => {
    expect(
      resolveTrackedFolderInput({ platform: "linux", workspaceRoot: "/srv/current", ...input }),
    ).toEqual(expected);
  });
});
