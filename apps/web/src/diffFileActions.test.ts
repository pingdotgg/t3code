import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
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

    expect(openInEditor).toHaveBeenCalledExactlyOnceWith("/home/alex/repo/~/notes.txt", {
      exactPath: true,
    });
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

  it("opens a file outside the thread's folder by its exact name in the editor", () => {
    const openInEditor = vi.fn();

    openDiffFilePrimaryAction({
      threadRef: null,
      filePath: "notes/report.txt:12",
      activeCwd: "/work/tracked",
      openInEditor,
    });

    expect(openInEditor).toHaveBeenCalledExactlyOnceWith("/work/tracked/notes/report.txt:12", {
      exactPath: true,
    });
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
    },
  );
});
