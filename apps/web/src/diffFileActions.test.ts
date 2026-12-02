import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { openDiffFilePrimaryAction, resolveDiffPathForWorkspace } from "./diffFileActions";
import { selectThreadRightPanelState, useRightPanelStore } from "./rightPanelStore";

const THREAD_REF = scopeThreadRef(
  EnvironmentId.make("environment-local"),
  ThreadId.make("thread-1"),
);

describe("openDiffFilePrimaryAction", () => {
  beforeEach(() => {
    useRightPanelStore.setState({ byThreadKey: {}, threadPanelVisibilityByThreadKey: {} });
  });

  it("keeps a literal tilde folder inside the repository when opening in the editor", () => {
    const openInEditor = vi.fn();

    openDiffFilePrimaryAction({
      threadRef: null,
      filePath: "~/notes.txt",
      activeCwd: "/home/alex/repo",
      openInEditor,
    });

    expect(openInEditor).toHaveBeenCalledExactlyOnceWith("/home/alex/repo/~/notes.txt");
  });

  it.each([
    {
      filePath: "frontend/Dockerfile",
      activeCwd: "/repo/frontend",
      repositoryRoot: "/repo",
      fileCwd: undefined,
      expected: "Dockerfile",
    },
    {
      filePath: "src/policy.ts",
      activeCwd: "/repo",
      repositoryRoot: "/repo",
      fileCwd: "/repo/packages/auth",
      expected: "packages/auth/src/policy.ts",
    },
    {
      filePath: "src/policy.ts",
      activeCwd: "/repo/packages",
      repositoryRoot: "/repo",
      fileCwd: "/repo/packages/auth",
      expected: "auth/src/policy.ts",
    },
    {
      filePath: "notes:1-2",
      activeCwd: "/repo",
      repositoryRoot: "/repo",
      fileCwd: "/repo/packages/auth",
      expected: "packages/auth/notes:1-2",
    },
  ])(
    "opens a diff in its workspace at $expected",
    ({ filePath, activeCwd, repositoryRoot, fileCwd, expected }) => {
      const openInEditor = vi.fn();

      openDiffFilePrimaryAction({
        threadRef: THREAD_REF,
        filePath,
        activeCwd,
        repositoryRoot,
        fileCwd,
        openInEditor,
      });

      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, THREAD_REF),
      ).toMatchObject({
        isOpen: true,
        activeSurfaceId: `file:${expected}`,
      });
      expect(openInEditor).not.toHaveBeenCalled();
    },
  );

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
      filePath: "Frontend\\src\\index.ts",
      workspaceRoot: "C:\\repo\\frontend",
      repositoryRoot: "C:\\repo",
      expected: "src/index.ts",
    },
    {
      filePath: "frontend/back\\slash.txt",
      workspaceRoot: "/repo/frontend",
      repositoryRoot: "/repo",
      expected: "back\\slash.txt",
    },
    {
      filePath: "back/slash/a.ts",
      workspaceRoot: "/repo/back\\slash",
      repositoryRoot: "/repo",
      expected: null,
    },
  ])(
    "resolves $filePath in $workspaceRoot",
    ({ filePath, workspaceRoot, repositoryRoot, expected }) => {
      expect(resolveDiffPathForWorkspace({ filePath, workspaceRoot, repositoryRoot })).toBe(
        expected,
      );
    },
  );

  // regression: #6174 opening diff files broke for repositories at a filesystem root
  it.each([
    { workspaceRoot: "/frontend", repositoryRoot: "/" },
    { workspaceRoot: "C:\\frontend", repositoryRoot: "C:\\" },
  ])("handles filesystem roots: $repositoryRoot", ({ workspaceRoot, repositoryRoot }) => {
    expect(
      resolveDiffPathForWorkspace({
        filePath: "frontend/index.ts",
        workspaceRoot,
        repositoryRoot,
      }),
    ).toBe("index.ts");
  });

  it.each([
    {
      filePath: "/repo/frontend/src/index.ts",
      workspaceRoot: "/repo/frontend",
      expected: "src/index.ts",
    },
    { filePath: "c:\\Repo\\src\\index.ts", workspaceRoot: "C:\\repo", expected: "src/index.ts" },
  ])(
    "opens absolute diff paths inside the workspace: $filePath",
    ({ filePath, workspaceRoot, expected }) => {
      expect(
        resolveDiffPathForWorkspace({ filePath, workspaceRoot, repositoryRoot: workspaceRoot }),
      ).toBe(expected);
    },
  );

  it.each([
    "backend/server.ts",
    "frontend2/app.ts",
    "frontend/../secret.ts",
    "frontend/..\\secret.ts",
    "C:secret.ts",
    "/repo/backend/server.ts",
    "/repo/frontend/../backend/server.ts",
    "/repo/frontend",
    "/etc/passwd",
  ])("does not open an out-of-project diff path: %s", (filePath) => {
    const openInEditor = vi.fn();

    openDiffFilePrimaryAction({
      threadRef: THREAD_REF,
      filePath,
      activeCwd: "/repo/frontend",
      repositoryRoot: "/repo",
      openInEditor,
    });

    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, THREAD_REF),
    ).toMatchObject({ isOpen: false });
    expect(openInEditor).not.toHaveBeenCalled();
  });
});
