import { describe, expect, it } from "vite-plus/test";
import { resolveDiffPathForWorkspace } from "./diffFileActions";

describe("resolveDiffPathForWorkspace", () => {
  it("resolves repository-relative diff files from a nested project", () => {
    expect(
      resolveDiffPathForWorkspace({
        filePath: "frontend/Dockerfile",
        workspaceRoot: "/repo/frontend",
        repositoryRoot: "/repo",
      }),
    ).toBe("Dockerfile");
  });

  it("preserves repository-relative paths in a separate worktree", () => {
    expect(
      resolveDiffPathForWorkspace({
        filePath: "frontend/Dockerfile",
        workspaceRoot: "/worktrees/feature",
        repositoryRoot: "/repo",
      }),
    ).toBe("frontend/Dockerfile");
  });

  it.each([
    {
      filePath: "Frontend/src\\index.ts",
      workspaceRoot: "C:\\repo\\frontend",
      repositoryRoot: "C:\\repo",
      expected: "src/index.ts",
    },
    {
      filePath: "a:1.ts",
      workspaceRoot: "/repo",
      repositoryRoot: "/repo",
      expected: "a:1.ts",
    },
    {
      filePath: "a:frontend/a:1.ts",
      workspaceRoot: "/repo/a:frontend",
      repositoryRoot: "/repo",
      expected: "a:1.ts",
    },
    {
      filePath: "/repo/a:1.ts",
      workspaceRoot: "/repo",
      repositoryRoot: "/repo",
      expected: "a:1.ts",
    },
  ])(
    "resolves $filePath in $workspaceRoot",
    ({ filePath, workspaceRoot, repositoryRoot, expected }) => {
      expect(resolveDiffPathForWorkspace({ filePath, workspaceRoot, repositoryRoot })).toBe(
        expected,
      );
    },
  );

  it.each([
    { filePath: "C:\\foo.ts", workspaceRoot: "/repo", repositoryRoot: "/repo" },
    { filePath: "C:/foo.ts", workspaceRoot: "/repo", repositoryRoot: "/repo" },
    { filePath: "a:1.ts", workspaceRoot: "C:\\repo", repositoryRoot: "C:\\repo" },
    { filePath: "a:1.ts", workspaceRoot: undefined, repositoryRoot: "/repo" },
    { filePath: "a:dir/../secret.ts", workspaceRoot: "/repo", repositoryRoot: "/repo" },
  ])(
    "rejects drive-prefixed or escaping path $filePath in $workspaceRoot",
    ({ filePath, workspaceRoot, repositoryRoot }) => {
      expect(resolveDiffPathForWorkspace({ filePath, workspaceRoot, repositoryRoot })).toBeNull();
    },
  );

  it.each([
    {
      filePath: "/repo/frontend/src/index.ts",
      workspaceRoot: "/repo/frontend",
      expected: "src/index.ts",
    },
  ])(
    "opens absolute diff paths inside the workspace: $filePath",
    ({ filePath, workspaceRoot, expected }) => {
      expect(
        resolveDiffPathForWorkspace({ filePath, workspaceRoot, repositoryRoot: workspaceRoot }),
      ).toBe(expected);
    },
  );

  it.each(["backend/server.ts", "frontend2/app.ts", "frontend/../secret.ts", "/etc/passwd"])(
    "does not open an out-of-project diff path: %s",
    (filePath) => {
      expect(
        resolveDiffPathForWorkspace({
          filePath,
          workspaceRoot: "/repo/frontend",
          repositoryRoot: "/repo",
        }),
      ).toBeNull();
    },
  );
});
