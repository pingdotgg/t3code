import { describe, expect, it } from "vite-plus/test";
import {
  commandCwdOutside,
  workspaceRelativeFilePath,
  newProjectFolderName,
  normalizeProjectPathForComparison,
  normalizeProjectPathForDispatch,
  resolvePastedPath,
  resolveWorkspaceFilePath,
} from "./path.ts";

describe("path helpers", () => {
  // regression: #63956 the folder a command ran in, kept on its row only outside the thread's own
  it.each([
    ["/work/guides", "/work/app", "/work/guides"],
    ["../guides", "/work/app", "/work/guides"],
    ["..\\guides\\docs", "C:\\work\\app", "C:\\work\\guides\\docs"],
    ["/work/app/src", "/work/app", undefined],
    ["src/../lib", "/work/app", undefined],
    ["../app", "/work/app", undefined],
    ["~/guides", "/work/app", undefined],
    ["../guides", null, undefined],
    ["/work/guides", null, "/work/guides"],
    [undefined, "/work/app", undefined],
  ])("reads a command folder %s from %s", (cwd, workspace, expected) => {
    expect(commandCwdOutside(cwd, workspace).cwd).toBe(expected);
  });

  // regression: #17923 literal colons in names are kept, not parsed as positions
  it.each([
    ["report:123", "/workspace", "/workspace/report:123"],
    ["src/file", "C:\\Workspace\\", "C:\\Workspace\\src\\file"],
  ])("resolves literal path %s within %s", (path, root, expected) => {
    expect(resolveWorkspaceFilePath(path, root)).toBe(expected);
  });

  it("keeps a drive-relative Windows path distinct from its root", () => {
    expect(normalizeProjectPathForDispatch("C:")).toBe("C:");
    expect(normalizeProjectPathForComparison("C:")).toBe("c:");
    expect(normalizeProjectPathForComparison("C:")).not.toBe(
      normalizeProjectPathForComparison("C:/"),
    );
    expect(normalizeProjectPathForComparison("C:/")).toBe(
      normalizeProjectPathForComparison("C:\\"),
    );
    expect(normalizeProjectPathForDispatch("C:\\repo\\")).toBe("C:\\repo");
  });

  it("names a new project's folder from any typed name", () => {
    expect(newProjectFolderName("Pinball Stats")).toBe("pinball-stats");
    expect(newProjectFolderName("  Café & Crème!  ")).toBe("cafe-creme");
    expect(newProjectFolderName("Đặt tên dự án")).toBe("dat-ten-du-an");
    expect(newProjectFolderName("Straßenbahn GROẞ")).toBe("strassenbahn-gross");
    expect(newProjectFolderName("Łódź sklep")).toBe("lodz-sklep");
    expect(newProjectFolderName("Øl på Þingvellir ı")).toBe("ol-pa-thingvellir-i");
    expect(newProjectFolderName("Aŉa")).toBe("ana");
    expect(newProjectFolderName("../../etc")).toBe("etc");
    expect(newProjectFolderName("🎱🎱")).toBe("project");
    expect(newProjectFolderName(`${"a".repeat(63)} b`)).toBe("a".repeat(63));
    expect(newProjectFolderName("Con")).toBe("con-project");
    expect(newProjectFolderName("LPT1")).toBe("lpt1-project");
    expect(newProjectFolderName("console")).toBe("console");
  });
});

describe("resolvePastedPath", () => {
  it.each([
    ["Finder, a space", "", "'/Users/me/Monarch Money'", "/Users/me/Monarch Money"],
    ["Finder, an apostrophe", "", "/Users/me/Bob\\'s\\ Stuff", "/Users/me/Bob's Stuff"],
    ["Bash printf %q", "", "/work/Acme\\,\\ Inc", "/work/Acme, Inc"],
    ["Bash escaped comma after three slashes", "", "///work/Acme\\,Inc", "///work/Acme,Inc"],
    ["Bash escaped comma after the root", "", "/\\,work/repo", "/,work/repo"],
    ["Explorer, a drive", "", '"C:\\Users\\me\\My Code"', "C:\\Users\\me\\My Code"],
    ["after a prefilled folder", "~/", "~/'/Users/me/My Code'", "/Users/me/My Code"],
  ])("reads the path copied from %s", (_source, previous, next, expected) => {
    expect(resolvePastedPath(previous, next)).toBe(expected);
  });

  it.each([
    ["typing a separator", "/Users/me", "/Users/me/"],
    ["deleting", "/Users/me/", "/Users/me"],
    ["mixed UNC share separator", "", "//host\\share\\team\\,notes"],
    ["mixed UNC prefix", "", "/\\host/share/team\\,notes/repo"],
    ["Windows separators", "", "C:\\Users\\me\\code"],
  ])("keeps %s", (_case, previous, next) => {
    expect(resolvePastedPath(previous, next)).toBe(next);
  });

  it.each(["/Users/me/a\\ b", "'/Users/me/My Code'"])(
    "leaves %s typed one character at a time",
    (typed) => {
      const box = [...typed].reduce((text, char) => resolvePastedPath(text, text + char), "");
      expect(box).toBe(typed);
    },
  );
});

describe("workspaceRelativeFilePath", () => {
  // regression: #9309 POSIX paths compare case-sensitively, Windows paths do not
  it.each([
    ["/Repo/Project/src/main.ts", "/repo/project", null],
    ["C:/USERS/mike/t3code/main.ts", "c:/users/MIKE/t3code", "main.ts"],
    ["/repo/project-two/a.ts", "/repo/project", null],
    // regression: #16354 a `..` that leaves the root is a host path, not a workspace path
    ["/repo/project/../other/notes.md", "/repo/project", null],
    ["C:\\repo\\project\\src\\..\\..\\notes.md", "C:\\repo\\project", null],
    ["/repo/project/docs/a/../b.md", "/repo/project", "docs/a/../b.md"],
    ["/repo/a/b.txt", "/repo", "a/b.txt"],
    ["C:\\Repo\\src\\main.ts", "c:/repo/", "src/main.ts"],
    ["\\\\SERVER\\Share\\Repo\\src\\main.ts", "\\\\server\\share\\repo", "src/main.ts"],
  ])("relates %s to %s", (path, workspaceRoot, relativePath) => {
    expect(workspaceRelativeFilePath(path, workspaceRoot)).toBe(relativePath);
  });
});
