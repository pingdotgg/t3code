import { describe, expect, it } from "vite-plus/test";

import { formatWorkspaceRelativePath } from "./filePathDisplay";

describe("formatWorkspaceRelativePath", () => {
  it("labels only relative paths, not Windows paths outside the workspace", () => {
    const workspaceRoot = "C:\\Users\\mike\\dev-stuff\\t3code";
    expect(
      formatWorkspaceRelativePath("C:\\Users\\mike\\.claude\\settings.json:3", workspaceRoot),
    ).toBe("C:/Users/mike/.claude/settings.json:3");
    expect(formatWorkspaceRelativePath("D:/data/report.csv", workspaceRoot)).toBe(
      "D:/data/report.csv",
    );
    expect(formatWorkspaceRelativePath("src/app.ts", workspaceRoot)).toBe("t3code/src/app.ts");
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
    expect(formatWorkspaceRelativePath(String.raw`/repo/back\slash.txt`, "/repo")).toBe(
      String.raw`repo/back\slash.txt`,
    );
    expect(formatWorkspaceRelativePath("/repo/back/slash.txt", "/repo")).toBe(
      "repo/back/slash.txt",
    );
    expect(formatWorkspaceRelativePath(String.raw`/C:\repo/a.txt`, String.raw`/C:\repo`)).toBe(
      String.raw`C:\repo/a.txt`,
    );
    expect(formatWorkspaceRelativePath(String.raw`/c:\repo/a.txt`, String.raw`/C:\repo`)).toBe(
      String.raw`/c:\repo/a.txt`,
    );
    expect(formatWorkspaceRelativePath("/c:/repo/src/a.ts:2", String.raw`C:\repo`)).toBe(
      "repo/src/a.ts:2",
    );
    expect(formatWorkspaceRelativePath(String.raw`/C:/repo/back\slash.txt`, "/C:")).toBe(
      String.raw`C:/repo/back\slash.txt`,
    );
    expect(
      formatWorkspaceRelativePath(String.raw`//server/share/repo/src\a.ts`, "//server/share/repo"),
    ).toBe("repo/src/a.ts");
    expect(formatWorkspaceRelativePath(String.raw`/\repo/back\slash.txt`, String.raw`/\repo`)).toBe(
      String.raw`\repo/back\slash.txt`,
    );
  });
});
