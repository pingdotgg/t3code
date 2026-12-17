import { describe, expect, it } from "vite-plus/test";

import { formatWorkspaceRelativePath } from "./filePathDisplay";

describe("formatWorkspaceRelativePath", () => {
  it("keeps a single folder label, trailing separators and the POSIX root", () => {
    expect(formatWorkspaceRelativePath("a.ts", "project")).toBe("project/a.ts");
    expect(formatWorkspaceRelativePath("/home/me/project/a.ts:4", "/home/me/project///")).toBe(
      "project/a.ts:4",
    );
    expect(formatWorkspaceRelativePath("/a.ts", "/")).toBe("/a.ts");
  });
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
});
