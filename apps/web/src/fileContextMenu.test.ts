import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";

import { useFileContextMenu, type FileContextMenuTarget } from "./fileContextMenu";
import type { RemoteOpenResolution } from "./remoteOpen";

const state = vi.hoisted(() => ({
  config: {
    availableEditors: ["cursor", "file-manager"],
    shellRevealInFileManager: true,
    shellRevealInFileManagerKind: "files",
    environment: { platform: { os: "linux" } },
  },
  remoteOpen: { state: { mode: "local-exec" }, isResolved: true } as RemoteOpenResolution,
  openInEditor: vi.fn(async () => ({ _tag: "Success" })),
  openRemoteEditorUrl: vi.fn(async (_url: string) => true),
  vaultRoots: ["/workspace/project"],
  lookupPending: false,
}));

vi.mock("@effect/atom-react", () => ({
  useAtomValue: (_atom: unknown, select: (config: typeof state.config) => unknown) =>
    select(state.config),
}));
vi.mock("gt-react", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react")>();
  return { ...gt, useMessages: () => gt.mSource };
});
vi.mock(import("./state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));
vi.mock("./components/files/useFileCopy", () => ({ useFileCopy: () => null }));
vi.mock(import("./workspaceEditors"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useEditorsForTargetLookup: () => async (input) =>
      state.lookupPending
        ? new Promise(() => {})
        : actual.editorsForTarget({
            ...input,
            platform: "linux",
            markerEntries: actual
              .workspaceMarkers(input)
              .map(({ path }) =>
                state.vaultRoots.some((root) => path === `${root}/.obsidian`)
                  ? { kind: "directory" }
                  : null,
              ),
          }),
  };
});
vi.mock("./editorMenuIcons", () => ({ useEditorMenuIcons: () => new Map() }));
vi.mock("./state/use-atom-command", () => ({ useAtomCommand: () => state.openInEditor }));
vi.mock(import("./remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenResolution: () => state.remoteOpen,
  useRemoteCapableEditors: () => ["vscode"],
  openRemoteEditorUrl: state.openRemoteEditorUrl,
}));

const BASE_TARGET = {
  environmentId: EnvironmentId.make("environment-local"),
  filePath: "src/index.ts",
  workspaceRoot: "/workspace/project",
};

describe("useFileContextMenu", () => {
  it.each<[string, RemoteOpenResolution]>([
    ["remote-unavailable", { state: { mode: "remote-unavailable" }, isResolved: true }],
    ["unresolved", { state: { mode: "local-exec" }, isResolved: false }],
  ])("offers no open actions when remote open is %s", async (_mode, resolution) => {
    state.remoteOpen = resolution;
    state.openInEditor.mockClear();
    const menu = useFileContextMenu(BASE_TARGET.environmentId);

    expect(await menu.buildItems(BASE_TARGET)).toEqual([]);
    await menu.activate("open", BASE_TARGET);
    await menu.activate("editor:vscode", BASE_TARGET);
    expect(state.openInEditor).not.toHaveBeenCalled();
  });

  it("opens files over SSH remote links instead of on the server host", async () => {
    state.remoteOpen = {
      state: { mode: "remote-links", host: { kind: "ssh-alias", host: "box", username: "me" } },
      isResolved: true,
    };
    state.openInEditor.mockClear();
    state.openRemoteEditorUrl.mockClear();
    const menu = useFileContextMenu(BASE_TARGET.environmentId);

    expect(await menu.buildItems(BASE_TARGET)).toEqual([
      {
        id: "open-with",
        label: "Open with",
        children: [{ id: "editor:vscode", label: "VS Code" }],
      },
    ]);
    await menu.activate("open", BASE_TARGET);
    await menu.activate("editor:vscode", BASE_TARGET);
    await menu.activate("editor:vscode", { ...BASE_TARGET, filePath: "src", isDirectory: true });
    expect(state.openInEditor).not.toHaveBeenCalled();
    expect(state.openRemoteEditorUrl.mock.calls).toEqual([
      ["vscode://vscode-remote/ssh-remote+me%40box/workspace/project/src/index.ts:1:1"],
      ["vscode://vscode-remote/ssh-remote+me%40box/workspace/project/src?windowId=_blank"],
    ]);
  });

  it("opens files on the server host when remote open is local-exec", async () => {
    state.remoteOpen = { state: { mode: "local-exec" }, isResolved: true };
    state.openInEditor.mockClear();
    const menu = useFileContextMenu(BASE_TARGET.environmentId);

    expect((await menu.buildItems(BASE_TARGET)).map((item) => item.id)).toEqual([
      "open",
      "reveal-in-folder",
      "open-with",
    ]);
    await menu.activate("open", BASE_TARGET);
    await menu.activate("editor:cursor", { ...BASE_TARGET, filePath: "report.txt:12" });
    expect(state.openInEditor.mock.calls).toEqual([
      [
        {
          environmentId: BASE_TARGET.environmentId,
          input: { cwd: "/workspace/project/src/index.ts", editor: "file-manager", position: {} },
        },
      ],
      [
        {
          environmentId: BASE_TARGET.environmentId,
          input: { cwd: "/workspace/project/report.txt:12", editor: "cursor", position: {} },
        },
      ],
    ]);
  });
  it("offers Obsidian only when a vault encloses the target", async () => {
    state.remoteOpen = { state: { mode: "local-exec" }, isResolved: true };
    state.config.availableEditors = ["obsidian", "file-manager"];
    state.openInEditor.mockClear();
    const menu = useFileContextMenu(BASE_TARGET.environmentId);
    const offersObsidian = async (target: FileContextMenuTarget) =>
      (await menu.buildItems(target)).some((item) => item.id === "open-with");

    const subfolder = { ...BASE_TARGET, filePath: "notes", isDirectory: true };
    const otherRepo = { ...BASE_TARGET, filePath: "Daily.md", workspaceRoot: "/workspace/other" };
    expect(await offersObsidian(otherRepo)).toBe(false);
    state.vaultRoots = ["/workspace/other"];
    expect(await offersObsidian(otherRepo)).toBe(true);
    state.vaultRoots = ["/workspace/project"];
    await menu.activate("editor:obsidian", otherRepo);
    expect(state.openInEditor).not.toHaveBeenCalled();
    await menu.activate("editor:obsidian", subfolder);
    expect(state.openInEditor).toHaveBeenCalledOnce();
    state.config.availableEditors = ["cursor", "file-manager"];
  });

  it("opens non-workspace editors without waiting for vault markers", async () => {
    state.remoteOpen = { state: { mode: "local-exec" }, isResolved: true };
    state.config.availableEditors = ["cursor", "obsidian", "file-manager"];
    state.lookupPending = true;
    state.openInEditor.mockClear();
    const menu = useFileContextMenu(BASE_TARGET.environmentId);

    await menu.activate("editor:cursor", BASE_TARGET);
    expect(state.openInEditor).toHaveBeenCalledOnce();
    state.lookupPending = false;
    state.config.availableEditors = ["cursor", "file-manager"];
  });
});
