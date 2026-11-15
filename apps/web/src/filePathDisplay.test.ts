import { describe, expect, it } from "vite-plus/test";

import { formatWorkspaceRelativePath } from "./filePathDisplay";

describe("formatWorkspaceRelativePath", () => {
  it("labels only relative paths, not Windows paths outside the workspace", () => {
    const workspaceRoot = "C:\\Users\\mike\\dev-stuff\\t2code";
    expect(
      formatWorkspaceRelativePath("C:\\Users\\mike\\.claude\\settings.json:3", workspaceRoot),
    ).toBe("C:/Users/mike/.claude/settings.json:3");
    expect(formatWorkspaceRelativePath("D:/data/report.csv", workspaceRoot)).toBe(
      "D:/data/report.csv",
    );
    expect(formatWorkspaceRelativePath("src/app.ts", workspaceRoot)).toBe("t2code/src/app.ts");
  });

  it("keeps home paths as written instead of labelling them as workspace paths", () => {
    expect(formatWorkspaceRelativePath("~/.claude/CLAUDE.md", "/workspace/t3code")).toBe(
      "~/.claude/CLAUDE.md",
    );
    expect(formatWorkspaceRelativePath("~\\.claude\\CLAUDE.md:3", "C:\\dev\\t3code")).toBe(
      "~/.claude/CLAUDE.md:3",
    );
  });

  it("keeps backslashes in POSIX file names literal", () => {
    expect(formatWorkspaceRelativePath(String.raw`/repo/back\slash.txt:4`, "/repo")).toBe(
      String.raw`repo/back\slash.txt:4`,
    );
    expect(formatWorkspaceRelativePath(String.raw`/C:/repo/src\a.ts:2`, String.raw`C:\repo`)).toBe(
      "repo/src/a.ts:2",
    );
    expect(
      formatWorkspaceRelativePath(String.raw`//server/share/repo/src\a.ts`, "//server/share/repo"),
    ).toBe("repo/src/a.ts");
  });
});
