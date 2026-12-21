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

  it("opens repository-relative diff files from a nested project", () => {
    const openInEditor = vi.fn();

    openDiffFilePrimaryAction({
      threadRef: THREAD_REF,
      filePath: "frontend/Dockerfile",
      activeCwd: "/repo/frontend",
      repositoryRoot: "/repo",
      openInEditor,
    });

    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, THREAD_REF),
    ).toMatchObject({
      isOpen: true,
      activeSurfaceId: "file:Dockerfile",
    });
    expect(openInEditor).not.toHaveBeenCalled();
  });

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
      filePath: "C:notes.txt",
      workspaceRoot: "/repo",
      repositoryRoot: "/repo",
      expected: "C:notes.txt",
    },
    {
      filePath: "a:repo/src/index.ts",
      workspaceRoot: "/repo",
      repositoryRoot: "/repo",
      expected: "a:repo/src/index.ts",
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

  it("opens a POSIX diff file whose name starts with a letter and colon", () => {
    const openInEditor = vi.fn();

    openDiffFilePrimaryAction({
      threadRef: THREAD_REF,
      filePath: "a:1.ts",
      activeCwd: "/repo",
      repositoryRoot: "/repo",
      openInEditor,
    });

    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, THREAD_REF),
    ).toMatchObject({
      isOpen: true,
      activeSurfaceId: "file:a:1.ts",
    });
    expect(openInEditor).not.toHaveBeenCalled();
  });

  it.each([
    { filePath: "C:\\foo.ts", workspaceRoot: "/repo", repositoryRoot: "/repo" },
    { filePath: "C:/foo.ts", workspaceRoot: "/repo", repositoryRoot: "/repo" },
    { filePath: "C:", workspaceRoot: "/repo", repositoryRoot: "/repo" },
    { filePath: "\\\\server\\share\\file.ts", workspaceRoot: "/repo", repositoryRoot: "/repo" },
    { filePath: "C:foo.ts", workspaceRoot: "C:\\repo", repositoryRoot: "C:\\repo" },
    { filePath: "a:1.ts", workspaceRoot: "C:\\repo", repositoryRoot: "C:\\repo" },
    { filePath: "C:foo.ts", workspaceRoot: undefined, repositoryRoot: undefined },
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
