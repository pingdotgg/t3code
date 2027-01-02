import { RegistryContext } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { AssetResource } from "@t3tools/contracts/assets";
import {
  CheckpointRef,
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationGetTurnDiffResult } from "@t3tools/contracts/checkpointDiff";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { VcsListRefsResult, VcsStatusResult } from "@t3tools/contracts/git";
import type {
  ReviewBranchCommitsResult,
  ReviewDiffPreviewResult,
  ReviewDiffPreviewSource,
} from "@t3tools/contracts/review";
import { DEFAULT_CLIENT_SETTINGS, type ClientSettings } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../test/render";
import { makeThreadFixture } from "~/test-fixtures";

type ResultAtom<A> = Atom.Atom<AsyncResult.AsyncResult<A, Error>>;

const state = vi.hoisted(() => ({
  thread: null as ReturnType<typeof makeThreadFixture> | null,
  threadRef: null as ScopedThreadRef | null,
  previews: new Map<string | null, ResultAtom<ReviewDiffPreviewResult>>(),
  patch: null as unknown as ResultAtom<ReviewDiffPreviewSource>,
  patchByPath: new Map<string, ResultAtom<ReviewDiffPreviewSource>>(),
  diffFilesCollapsed: false,
  project: { workspaceRoot: "/project", repositoryIdentity: null } as {
    workspaceRoot: string;
    repositoryIdentity: { rootPath: string } | null;
    trackedFolders?: ReadonlyArray<unknown>;
  },
  toolCallItem: null as unknown,
  config: null as unknown as Atom.Atom<null>,
  status: null as unknown as ResultAtom<VcsStatusResult>,
  statusByCwd: new Map<string, ResultAtom<VcsStatusResult>>(),
  taskFolder: null as ResultAtom<unknown> | null,
  localRefs: null as unknown as ResultAtom<VcsListRefsResult>,
  remoteRefs: null as unknown as ResultAtom<VcsListRefsResult>,
  commits: null as unknown as ResultAtom<ReviewBranchCommitsResult>,
  checkpoints: [] as unknown[],
  checkpointDiff: null as Partial<OrchestrationGetTurnDiffResult> | null,
  checkpointDiffReads: 0,
  turnItemDetailReads: 0,
  editorOpens: [] as string[],
}));

vi.mock("~/state/server", () => ({
  serverEnvironment: { configValueAtom: () => state.config },
}));
vi.mock("~/state/review", () => ({
  reviewEnvironment: {
    diffPreview: ({ input }: { input: { baseRef?: string } }) =>
      state.previews.get(input.baseRef ?? null)!,
    branchCommits: () => state.commits,
    diffFilePatch: ({ input }: { input: { request: { file: { path: string } } } }) =>
      state.patchByPath.get(input.request.file.path) ?? state.patch,
    diffFileContents: {},
  },
}));
vi.mock("~/state/vcs", () => ({
  vcsEnvironment: {
    status: ({ input }: { input: { cwd: string } }) =>
      state.statusByCwd.get(input.cwd) ?? state.status,
    listRefs: ({ input }: { input: { refKind: "local" | "remote" } }) =>
      input.refKind === "local" ? state.localRefs : state.remoteRefs,
  },
}));
vi.mock("~/state/entities", () => ({
  useThreadWorkspace: () =>
    state.thread === null
      ? null
      : { projectId: state.thread.projectId, worktreePath: state.thread.worktreePath },
  useProject: () => state.project,
  useThreadCheckpointSummaries: () => state.checkpoints,
  useQuietThreadVisibleTurnItems: () => [],
  useQuietThreadProjection: () => null,
  useEnvironmentSupportsReviewFileGroups: () => true,
}));
vi.mock("~/state/filesystem", () => ({
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
  filesystemEnvironment: { taskFolder: () => state.taskFolder },
}));
vi.mock("~/hooks/useSettings", () => ({
  useClientSettings: (select: (settings: ClientSettings) => unknown) =>
    select({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: state.diffFilesCollapsed }),
  updateClientSettings: async () => {},
}));
vi.mock("~/hooks/useTheme", () => ({
  useRenderedAppearance: () => "dark",
  getRenderedAppearance: () => "dark",
  subscribeRenderedAppearance: () => () => {},
}));
vi.mock("~/state/queries", () => ({
  useCheckpointDiff: (_input: unknown, options?: { readonly enabled?: boolean }) => {
    if (options?.enabled) state.checkpointDiffReads += 1;
    return { data: state.checkpointDiff, error: null, isPending: false };
  },
  useTurnItemDetail: (target: unknown) => {
    if (target !== null) state.turnItemDetailReads += 1;
    return {
      data: state.toolCallItem ? { item: state.toolCallItem } : null,
      error: null,
      isPending: false,
    };
  },
  useDebouncedValue: <A,>(value: A) => value,
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => async () => {} }));
vi.mock("~/editorPreferences", () => ({
  useOpenInPreferredEditor: () => async (target: string) => {
    state.editorOpens.push(target);
    return { _tag: "Success" };
  },
}));
vi.mock("~/fileContextMenu", () => ({ useFileContextMenuHandler: () => () => {} }));
vi.mock("~/browser/useOpenLink", () => ({ useOpenLink: () => async () => {} }));
vi.mock("./diffs/DiffCommentAnnotation", () => ({
  DiffCommentAnnotation: ({
    kind,
    text,
    onTextChange,
  }: {
    kind: "draft" | "comment";
    text: string;
    onTextChange?: (text: string) => void;
  }) =>
    kind === "draft" ? (
      <textarea
        aria-label="Draft review comment"
        value={text}
        onChange={(event) => onTextChange?.(event.target.value)}
      />
    ) : null,
}));
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlState: (
    environmentId: EnvironmentId | null,
    resource: AssetResource | null,
    revision?: string | null,
  ) => {
    const valid =
      environmentId === EnvironmentId.make("environment") &&
      resource !== null &&
      (resource._tag === "draft-workspace-file"
        ? resource.cwd === cwd && resource.path.startsWith(`${cwd}/`)
        : (resource._tag === "workspace-file" || resource._tag === "media-file") &&
          state.thread !== null &&
          resource.threadId === state.thread.id &&
          resource.path.startsWith(`${cwd}/`));
    if (!valid) {
      return { _tag: "Failure" as const };
    }
    return {
      _tag: "Success" as const,
      url: `data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==#${revision ?? ""}`,
      expiresAt: Number.MAX_SAFE_INTEGER,
    };
  },
}));
vi.mock("./diffs/DiffFileTree", () => ({ DiffFileTree: () => null }));
vi.mock("./DiffFilePathCopyButton", () => ({ DiffFilePathCopyButton: () => null }));

import DiffPanel from "./DiffPanel";
import { RightPanelSheet } from "./RightPanelSheet";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useDiffPanelSessionStore, useDiffPanelStore } from "~/diffPanelStore";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";

const cwd = "/project-worktree";
const errorMessage = "Could not find a common commit between 'origin/orphan' and HEAD.";

function preview(): ReviewDiffPreviewResult {
  return {
    cwd,
    generatedAt: DateTime.makeUnsafe("2026-10-30T00:00:00Z"),
    sources: [
      {
        id: "branch",
        kind: "branch-range",
        title: "Changes",
        baseRef: "main",
        headRef: "dev",
        diff: "",
        diffHash: "empty",
        truncated: false,
        patchesDeferred: true,
        files: [],
      },
    ],
  };
}

function setup(failedBaseRef: string | null) {
  const reset = () => {
    useDiffPanelStore.setState({
      byThreadKey: {},
      branchBaseRefByThreadKey: {},
      gitRepositoryPathByThreadKey: {},
    });
    useDiffPanelSessionStore.setState({
      collapsedFileKeysByScopeKey: {},
      knownFileKeysByScopeKey: {},
    });
    useRightPanelStore.setState({ byThreadKey: {}, threadPanelVisibilityByThreadKey: {} });
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    });
  };
  reset();
  state.diffFilesCollapsed = false;
  state.project = { workspaceRoot: "/project", repositoryIdentity: null };
  state.statusByCwd.clear();
  state.patchByPath.clear();
  state.taskFolder = null;
  state.toolCallItem = null;
  state.checkpoints = [];
  state.checkpointDiff = null;
  state.checkpointDiffReads = 0;
  state.turnItemDetailReads = 0;
  state.editorOpens = [];
  const patch = Atom.make<AsyncResult.AsyncResult<ReviewDiffPreviewSource, Error>>(
    AsyncResult.initial(),
  );
  state.patch = patch;
  state.threadRef = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
  };
  state.thread = makeThreadFixture({
    ...state.threadRef,
    id: state.threadRef.threadId,
    projectId: ProjectId.make("project"),
    branch: "dev",
    worktreePath: cwd,
  });
  state.previews.clear();
  state.previews.set(null, Atom.make(AsyncResult.success(preview())));
  state.previews.set("main", Atom.make(AsyncResult.success(preview())));
  state.previews.set(failedBaseRef, Atom.make(AsyncResult.fail(new Error(errorMessage))));
  state.config = Atom.make(null);
  state.status = Atom.make(
    AsyncResult.success({
      isRepo: true,
      hasPrimaryRemote: true,
      isDefaultRef: false,
      refName: "dev",
      hasWorkingTreeChanges: false,
      workingTree: { rootPath: cwd, files: [], insertions: 0, deletions: 0 },
      hasUpstream: true,
      aheadCount: 0,
      behindCount: 0,
      pr: null,
    }),
  );
  const refs = (names: string[], isRemote: boolean): VcsListRefsResult => ({
    isRepo: true,
    hasPrimaryRemote: true,
    nextCursor: null,
    totalCount: names.length,
    refs: names.map((name) => ({
      name,
      isRemote,
      ...(isRemote ? { remoteName: "origin" } : {}),
      current: name === "dev",
      isDefault: name === "main",
      worktreePath: null,
    })),
  });
  state.localRefs = Atom.make(AsyncResult.success(refs(["dev", "main"], false)));
  state.remoteRefs = Atom.make(AsyncResult.success(refs(["origin/orphan"], true)));
  state.commits = Atom.make(AsyncResult.success({ commits: [], truncated: false }));
  useDiffPanelStore.getState().selectBranchBaseRef(state.threadRef, failedBaseRef);
  const registry = AtomRegistry.make();
  return {
    registry,
    patch,
    threadRef: state.threadRef,
    [Symbol.dispose]() {
      registry.dispose();
      reset();
    },
  };
}

// The file panel reads below the thread's folder; anything else goes to the editor.
it.each([
  { repository: `${cwd}/api`, surface: "file:api/notes.txt" },
  { repository: "/elsewhere/api", surface: null },
])("opens a selected repository's changed file at $repository", async ({ repository, surface }) => {
  using context = setup(null);
  const path = "notes.txt";
  const metadata = preview();
  const source = {
    ...metadata.sources[0]!,
    kind: "working-tree" as const,
    files: [{ path, previousPath: null, additions: 1, deletions: 0 }],
  };
  state.previews.set(null, Atom.make(AsyncResult.success({ ...metadata, sources: [source] })));
  const threadFolderStatus = AsyncResult.getOrThrow(context.registry.get(state.status));
  state.status = Atom.make(AsyncResult.success({ ...threadFolderStatus, isRepo: false }));
  state.project = { ...state.project, trackedFolders: [{}] };
  state.taskFolder = Atom.make(
    AsyncResult.success({
      taskFolder: {
        root: cwd,
        repositories: [
          { repositoryPath: "/project/web", name: "web", worktreePath: `${cwd}/web` },
          { repositoryPath: "/project/api", name: "api", worktreePath: repository },
        ],
      },
    }),
  );
  useDiffPanelStore.getState().selectGitScope(context.threadRef, "unstaged", "/project/api");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId={null}
          visible
        />
      </div>
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByRole("button", { name: "Repository: api" })).toBeVisible();
  await userEvent.click(screen.getByText(path, { exact: true }));
  const { activeSurfaceId } = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    context.threadRef,
  );
  expect(activeSurfaceId?.startsWith("file:") ? activeSurfaceId : null).toBe(surface);
  expect(state.editorOpens).toEqual(surface === null ? [`${repository}/${path}`] : []);
});

it("starts the file list below toolbar controls that wrap in a narrow right panel", async () => {
  using context = setup(null);
  const metadata = preview();
  const source = {
    ...metadata.sources[0]!,
    files: [{ path: "notes.txt", previousPath: null, additions: 6, deletions: 0 }],
  };
  state.previews.set(null, Atom.make(AsyncResult.success({ ...metadata, sources: [source] })));
  state.project = { ...state.project, trackedFolders: [{}] };
  state.taskFolder = Atom.make(
    AsyncResult.success({
      taskFolder: {
        root: cwd,
        repositories: [{ repositoryPath: "/project/api", name: "api", worktreePath: `${cwd}/api` }],
      },
    }),
  );
  useDiffPanelStore.getState().selectGitScope(context.threadRef, "branch", "/project/api");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div data-preview-panel-mode="inline" style={{ width: 534 }}>
        <div data-right-panel-surface-content style={{ height: 600 }}>
          <DiffPanel
            mode="embedded"
            threadRef={context.threadRef}
            composerDraftTarget={context.threadRef}
            workspaceMutationId={null}
            visible
          />
        </div>
      </div>
    </RegistryContext.Provider>,
  );
  const scope = screen.getByRole("button", { name: "Diff scope: Changes" });
  const actions = screen.getByRole("button", { name: "Collapse all files" });
  await expect.element(screen.getByRole("button", { name: "Repository: api" })).toBeVisible();
  await expect.element(actions).toBeVisible();
  const controls = actions.element().getBoundingClientRect();
  expect(controls.top).toBeGreaterThanOrEqual(scope.element().getBoundingClientRect().bottom);
  const files = actions.element().closest("[data-surface-subheader]")!.nextElementSibling!;
  expect(files.getBoundingClientRect().top).toBeGreaterThanOrEqual(controls.bottom);
});

// A repository the picker selects in a plain task folder has a status of its own.
it.each([
  { checkout: "the thread folder", repository: null },
  { checkout: "another repository", repository: `${cwd}/api` },
])("rereads the Uncommitted list after the Git menu commits $checkout", async ({ repository }) => {
  using context = setup(null);
  const path = "committed.txt";
  const metadata = preview();
  const source = {
    ...metadata.sources[0]!,
    kind: "working-tree" as const,
    files: [{ path, previousPath: null, additions: 1, deletions: 0 }],
  };
  let reads = 0;
  state.previews.set(
    null,
    Atom.readable(() => {
      reads += 1;
      return AsyncResult.success({ ...metadata, sources: [source] });
    }),
  );
  const dirty = (insertions: number) =>
    AsyncResult.success({
      isRepo: true,
      hasPrimaryRemote: true,
      isDefaultRef: false,
      refName: "dev",
      hasWorkingTreeChanges: insertions > 0,
      workingTree: { rootPath: cwd, files: [], insertions, deletions: 0 },
      hasUpstream: true,
      aheadCount: 0,
      behindCount: 0,
      pr: null,
    });
  const status = Atom.make(dirty(1));
  if (repository === null) {
    state.status = status;
  } else {
    state.status = Atom.make(
      AsyncResult.success({
        ...AsyncResult.getOrThrow(dirty(0)),
        isRepo: false,
        refName: null,
        workingTree: { files: [], insertions: 0, deletions: 0 },
      }),
    );
    state.statusByCwd.set(repository, status);
    state.project = { ...state.project, trackedFolders: [{}] };
    state.taskFolder = Atom.make(
      AsyncResult.success({
        taskFolder: {
          root: cwd,
          repositories: [{ repositoryPath: repository, name: "api", worktreePath: repository }],
        },
      }),
    );
  }
  useDiffPanelStore.getState().selectGitScope(context.threadRef, "unstaged");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId={null}
          visible
        />
      </div>
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText(path, { exact: true })).toBeVisible();
  const readsBeforeCommit = reads;
  // The commit leaves nothing uncommitted, and status says so.
  context.registry.set(status, dirty(0));
  await vi.waitFor(() => expect(reads).toBeGreaterThan(readsBeforeCommit));
});

it.each([false])(
  "expands an unloaded file on the first click with default collapse %s",
  async (collapsed) => {
    using context = setup("origin/orphan");
    state.diffFilesCollapsed = collapsed;
    const path = `pending-${collapsed}.txt`;
    const metadata = preview();
    const source = {
      ...metadata.sources[0]!,
      files: [{ path, previousPath: null, additions: 1, deletions: 1 }],
    };
    state.previews.set("main", Atom.make(AsyncResult.success({ ...metadata, sources: [source] })));
    useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
    await using screen = await render(
      <RegistryContext.Provider value={context.registry}>
        <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
          <DiffPanel
            threadRef={context.threadRef}
            composerDraftTarget={context.threadRef}
            workspaceMutationId={null}
            visible
          />
        </div>
      </RegistryContext.Provider>,
    );
    const toggle = screen.getByRole("button", { name: `Expand ${path}`, exact: true });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(toggle);
    await act(() =>
      context.registry.set(
        context.patch,
        AsyncResult.success({
          ...source,
          diff: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-before\n+after\n`,
        }),
      ),
    );
    const loadedToggle = screen.getByRole("button", { name: `Collapse ${path}`, exact: true });
    await expect.element(loadedToggle).toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByText("after", { exact: true })).toBeVisible();
    await userEvent.click(loadedToggle);
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  },
);

const longFileLines = Array.from({ length: 300 }, (_, index) => `SELECT ${index + 1};`);

async function renderLongFileDiff(context: ReturnType<typeof setup>, path: string) {
  const metadata = preview();
  const source = {
    ...metadata.sources[0]!,
    files: [{ path, previousPath: null, additions: longFileLines.length, deletions: 0 }],
  };
  state.previews.set("main", Atom.make(AsyncResult.success({ ...metadata, sources: [source] })));
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    await render(
      <RegistryContext.Provider value={context.registry}>
        <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
          <DiffPanel
            threadRef={context.threadRef}
            composerDraftTarget={context.threadRef}
            workspaceMutationId={null}
            visible
          />
        </div>
        <textarea aria-label="Paste target" />
      </RegistryContext.Provider>,
    ),
  );
  await userEvent.click(screen.getByRole("button", { name: `Expand ${path}`, exact: true }));
  await act(() =>
    context.registry.set(
      context.patch,
      AsyncResult.success({
        ...source,
        diff: `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${longFileLines.length} @@\n${longFileLines.map((line) => `+${line}\n`).join("")}`,
      }),
    ),
  );
  await expect.element(screen.getByText(longFileLines[0]!, { exact: true })).toBeVisible();
  const pasteTarget = screen
    .getByRole("textbox", { name: "Paste target" })
    .element() as HTMLTextAreaElement;
  // A copy that writes nothing must not pass with an earlier test's clipboard.
  pasteTarget.value = "nothing was copied";
  pasteTarget.select();
  await userEvent.copy();
  pasteTarget.value = "";
  return {
    screen: stack.move(),
    row: (line: number) =>
      screen.container
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelector<HTMLElement>(`[data-line="${line}"]`) ?? null,
    scroller: screen.container.querySelector<HTMLElement>(".diff-render-surface")!,
    copiedRows: async () => {
      await userEvent.copy();
      pasteTarget.focus();
      await userEvent.paste();
      return pasteTarget.value.trimEnd().split("\n");
    },
  };
}

it("copies every row of a long file after select all inside its diff", async () => {
  using context = setup("origin/orphan");
  const diff = await renderLongFileDiff(context, "select-all.sql");
  await using _screen = diff.screen;
  await userEvent.click(diff.row(2)!);
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
  expect(await diff.copiedRows()).toEqual(longFileLines);
});

it("copies a selection whose first row has scrolled out of the mounted rows", async () => {
  using context = setup("origin/orphan");
  const diff = await renderLongFileDiff(context, "scrolled-selection.sql");
  await using _screen = diff.screen;
  await userEvent.click(diff.row(1)!);
  const last = diff.row(20)!;
  const selected = new Promise((resolve) =>
    document.addEventListener("selectionchange", resolve, { once: true }),
  );
  document.getSelection()!.setBaseAndExtent(diff.row(1)!, 0, last, last.childNodes.length);
  await selected;
  diff.scroller.scrollTop = 4000;
  await vi.waitFor(() => {
    expect(diff.row(205)).not.toBeNull();
    expect(diff.row(1)).toBeNull();
  });
  expect(await diff.copiedRows()).toEqual(longFileLines.slice(0, 20));
});

it("says a turn diff cut off at the server's size limit is incomplete", async () => {
  using context = setup("origin/orphan");
  state.checkpoints = [
    {
      runId: "run",
      checkpointTurnCount: 1,
      checkpointRef: "ref",
      status: "ready",
      files: [],
      assistantMessageId: null,
      completedAt: "2026-01-01T00:00:00Z",
    },
  ];
  state.checkpointDiff = {
    diff: "diff --git a/first.txt b/first.txt\n--- a/first.txt\n+++ b/first.txt\n@@ -0,0 +1 @@\n+visible\n\n[truncated]",
  };
  useDiffPanelStore.getState().selectTurn(context.threadRef, RunId.make("run"));
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId={null}
          visible
        />
      </div>
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText("first.txt", { exact: true }).first()).toBeVisible();
  await expect
    .element(screen.getByText("This preview exceeds the size limit. Changes shown are incomplete."))
    .toBeVisible();
});

it("opens a tool call diff expanded and uses the path its agent recorded", async () => {
  using context = setup("origin/orphan");
  state.diffFilesCollapsed = true;
  // A local thread in a project that is the repository's apps/web folder.
  state.thread = { ...state.thread!, worktreePath: null };
  state.project = { workspaceRoot: "/repo/apps/web", repositoryIdentity: { rootPath: "/repo" } };
  const status = AsyncResult.getOrThrow(context.registry.get(state.status));
  state.status = Atom.make(
    AsyncResult.success({ ...status, workingTree: { ...status.workingTree, rootPath: "/repo" } }),
  );
  // Claude's Edit can record a path relative to the workspace, unlike the repository's diffs.
  state.toolCallItem = {
    type: "file_change",
    fileName: "src/a.ts",
    diffStr: "--- src/a.ts\n+++ src/a.ts\n@@ -1 +1 @@\n-before\n+after\n",
  };
  useDiffPanelStore.getState().selectToolCall(context.threadRef, {
    threadId: context.threadRef.threadId,
    itemId: TurnItemId.make("edit"),
    revision: "1",
  });
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div className="flex h-[600px] flex-col">
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId={null}
          visible
        />
      </div>
    </RegistryContext.Provider>,
  );
  await expect
    .element(screen.getByRole("button", { name: "Collapse src/a.ts", exact: true }))
    .toHaveAttribute("aria-expanded", "true");
  await userEvent.click(screen.getByText("src/a.ts", { exact: true }));
  await vi.waitFor(() =>
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, context.threadRef),
    ).toMatchObject({ activeSurfaceId: "file:src/a.ts" }),
  );
});

it("does not call a declined edit's message an unsupported diff", async () => {
  using context = setup("origin/orphan");
  state.toolCallItem = {
    type: "file_change",
    status: "failed",
    fileName: "greeting.txt",
    oldStr: "hello world",
    newStr: "hello there",
    diffStr: "The user declined this request.",
  };
  useDiffPanelStore.getState().selectToolCall(context.threadRef, {
    threadId: context.threadRef.threadId,
    itemId: TurnItemId.make("declined-edit"),
    revision: "1",
  });
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div className="flex h-[600px] flex-col">
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId={null}
          visible
        />
      </div>
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText("The user declined this request.")).toBeVisible();
  expect(screen.getByText(/Unsupported diff format/).query()).toBeNull();
});

const apiTaskFolder = {
  taskFolder: {
    root: cwd,
    projectIsWorktree: false,
    repositories: [{ repositoryPath: "/project/api", worktreePath: `${cwd}/api`, name: "api" }],
  },
};

it("retries repository discovery when the task folder could not be loaded", async () => {
  using context = setup("origin/orphan");
  let failed = true;
  state.taskFolder = Atom.make(() =>
    failed
      ? AsyncResult.fail(new Error("Cannot list worktrees"))
      : AsyncResult.success(apiTaskFolder),
  );
  useDiffPanelStore.getState().selectGitScope(context.threadRef, "branch", "/project/api");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel
        threadRef={context.threadRef}
        composerDraftTarget={context.threadRef}
        workspaceMutationId={null}
        visible
      />
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText("Cannot list worktrees")).toBeVisible();
  failed = false;
  await userEvent.click(screen.getByRole("button", { name: "Refresh diff" }));
  await expect.element(screen.getByRole("button", { name: "Repository: api" })).toBeVisible();
});

it("selects the first matching base ref on Enter after searching in the default checkout", async () => {
  using context = setup("origin/orphan");
  state.taskFolder = Atom.make(AsyncResult.success(apiTaskFolder));
  const metadata = preview();
  state.previews.set(
    "main",
    Atom.make(
      AsyncResult.success({
        ...metadata,
        sources: [
          {
            ...metadata.sources[0]!,
            files: [{ path: "api.test.ts", previousPath: null, additions: 2, deletions: 0 }],
          },
        ],
      }),
    ),
  );
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel
        threadRef={context.threadRef}
        composerDraftTarget={context.threadRef}
        workspaceMutationId={null}
        visible
      />
    </RegistryContext.Provider>,
  );
  await userEvent.click(screen.getByRole("combobox", { name: /Change comparison target/ }));
  const searchInput = page.getByPlaceholder("Search refs...");
  await userEvent.type(searchInput, "orphan");
  await expect.element(page.getByRole("option", { name: /origin\/orphan/ })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect.element(searchInput).not.toBeInTheDocument();
  const key = scopedThreadKey(context.threadRef);
  await vi.waitFor(() => {
    expect(useDiffPanelStore.getState().byThreadKey[key]).toEqual({
      kind: "branch",
      baseRef: "origin/orphan",
    });
    expect(useDiffPanelStore.getState().branchBaseRefByThreadKey[key]).toBe("origin/orphan");
    expect(useDiffPanelStore.getState().gitRepositoryPathByThreadKey[key]).toBe("/project/api");
  });
});
it("skips diff, patch, status, checkpoint, and ref queries while hidden and loads them on show", async () => {
  using context = setup("origin/orphan");
  const path = "changed.ts";
  const metadata = preview();
  const source = {
    ...metadata.sources[0]!,
    files: [{ path, previousPath: null, additions: 1, deletions: 0 }],
  };
  let previewReads = 0;
  let patchReads = 0;
  let statusReads = 0;
  let localRefReads = 0;
  let remoteRefReads = 0;
  let commitReads = 0;
  const statusValue = context.registry.get(state.status);
  const localRefsValue = context.registry.get(state.localRefs);
  const remoteRefsValue = context.registry.get(state.remoteRefs);
  const commitsValue = context.registry.get(state.commits);

  state.previews.set(
    "main",
    Atom.readable(() => {
      previewReads += 1;
      return AsyncResult.success({ ...metadata, sources: [source] });
    }),
  );
  state.patch = Atom.readable(() => {
    patchReads += 1;
    return AsyncResult.success({
      ...source,
      diff: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-before\n+after\n`,
    });
  });
  state.status = Atom.readable(() => {
    statusReads += 1;
    return statusValue;
  });
  state.localRefs = Atom.readable(() => {
    localRefReads += 1;
    return localRefsValue;
  });
  state.remoteRefs = Atom.readable(() => {
    remoteRefReads += 1;
    return remoteRefsValue;
  });
  state.commits = Atom.readable(() => {
    commitReads += 1;
    return commitsValue;
  });
  state.checkpoints = [
    {
      runId: RunId.make("run-1"),
      checkpointTurnCount: 1,
      checkpointRef: CheckpointRef.make("refs/t3/root-1"),
      status: "ready",
      files: [],
      assistantMessageId: null,
      completedAt: "2026-01-01T00:00:00Z",
    },
  ];
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");

  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId="mut-1"
          visible={false}
        />
      </div>
    </RegistryContext.Provider>,
  );

  // Mutations and selection changes while hidden must fire zero diff/VCS/checkpoint/ref queries.
  await screen.rerender(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId="mut-2"
          visible={false}
        />
      </div>
    </RegistryContext.Provider>,
  );
  await act(() => {
    useDiffPanelStore.getState().selectTurn(context.threadRef, RunId.make("run-1"));
  });
  await act(() => {
    useDiffPanelStore.getState().selectToolCall(context.threadRef, {
      threadId: context.threadRef.threadId,
      itemId: TurnItemId.make("edit"),
      revision: "1",
    });
  });
  expect({
    previewReads,
    patchReads,
    statusReads,
    localRefReads,
    remoteRefReads,
    commitReads,
    checkpointDiffReads: state.checkpointDiffReads,
    turnItemDetailReads: state.turnItemDetailReads,
  }).toEqual({
    previewReads: 0,
    patchReads: 0,
    statusReads: 0,
    localRefReads: 0,
    remoteRefReads: 0,
    commitReads: 0,
    checkpointDiffReads: 0,
    turnItemDetailReads: 0,
  });

  await screen.rerender(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId="mut-2"
          visible
        />
      </div>
    </RegistryContext.Provider>,
  );
  expect(state.turnItemDetailReads).toBeGreaterThan(0);

  await act(() => {
    useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  });

  await expect.element(screen.getByText(path, { exact: true })).toBeVisible();
  expect(previewReads).toBeGreaterThan(0);
  expect(patchReads).toBeGreaterThan(0);
  expect(statusReads).toBeGreaterThan(0);
  expect(localRefReads).toBe(0);
  expect(remoteRefReads).toBe(0);
  expect(commitReads).toBe(0);

  await userEvent.click(screen.getByRole("button", { name: /^Diff scope:/ }));
  await vi.waitFor(() => expect(commitReads).toBeGreaterThan(0));
});

it("defers listRefs queries until the base-ref picker is opened", async () => {
  using context = setup("origin/orphan");
  let localRefReads = 0;
  let remoteRefReads = 0;
  const localRefsValue = context.registry.get(state.localRefs);
  const remoteRefsValue = context.registry.get(state.remoteRefs);
  state.localRefs = Atom.readable(() => {
    localRefReads += 1;
    return localRefsValue;
  });
  state.remoteRefs = Atom.readable(() => {
    remoteRefReads += 1;
    return remoteRefsValue;
  });
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");

  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel
        threadRef={context.threadRef}
        composerDraftTarget={context.threadRef}
        workspaceMutationId={null}
        visible
      />
    </RegistryContext.Provider>,
  );

  const combobox = screen.getByRole("combobox", { name: /Change comparison target/ });
  await expect.element(combobox).toBeVisible();
  expect(localRefReads).toBe(0);
  expect(remoteRefReads).toBe(0);

  await userEvent.click(combobox);
  await expect.element(page.getByRole("option", { name: "main", exact: true })).toBeVisible();
  await expect.element(page.getByRole("option", { name: /origin\/orphan/ })).toBeVisible();
  expect(localRefReads).toBeGreaterThan(0);
  expect(remoteRefReads).toBeGreaterThan(0);
});

it("preserves unsaved annotation drafts across hide and reopen without reading while hidden", async () => {
  using context = setup("origin/orphan");
  const path = "annotated.ts";
  const metadata = preview();
  const source = {
    ...metadata.sources[0]!,
    files: [{ path, previousPath: null, additions: 1, deletions: 1 }],
  };
  let previewReads = 0;
  let patchReads = 0;
  state.previews.set(
    "main",
    Atom.readable(() => {
      previewReads += 1;
      return AsyncResult.success({ ...metadata, sources: [source] });
    }),
  );
  state.patch = Atom.readable(() => {
    patchReads += 1;
    return AsyncResult.success({
      ...source,
      diff: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-before\n+after\n`,
    });
  });
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");

  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId="mut-1"
          visible
        />
      </div>
    </RegistryContext.Provider>,
  );

  const addedLine = screen.getByText("after", { exact: true });
  await expect.element(addedLine).toBeVisible();
  await userEvent.hover(addedLine);
  const gutterButton = await vi.waitFor(() => {
    const button = screen.container
      .querySelector("diffs-container")
      ?.shadowRoot?.querySelector<HTMLButtonElement>("[data-utility-button]");
    expect(button).not.toBeNull();
    return button!;
  });
  await userEvent.click(gutterButton);

  const draftBox = screen.getByRole("textbox", { name: "Draft review comment", exact: true });
  await expect.element(draftBox).toBeVisible();
  await userEvent.fill(draftBox, "Keep this unsaved comment");
  await expect.element(draftBox).toHaveValue("Keep this unsaved comment");

  const previewReadsBeforeHide = previewReads;
  const patchReadsBeforeHide = patchReads;

  await screen.rerender(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId="mut-1"
          visible={false}
        />
      </div>
    </RegistryContext.Provider>,
  );
  await screen.rerender(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId="mut-2"
          visible={false}
        />
      </div>
    </RegistryContext.Provider>,
  );

  expect(previewReads).toBe(previewReadsBeforeHide);
  expect(patchReads).toBe(patchReadsBeforeHide);

  await screen.rerender(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId="mut-2"
          visible
        />
      </div>
    </RegistryContext.Provider>,
  );

  await expect.element(draftBox).toBeVisible();
  await expect.element(draftBox).toHaveValue("Keep this unsaved comment");

  // Changing scope while hidden must drop the previous scope's retained preview instead of reusing it.
  await screen.rerender(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId="mut-2"
          visible={false}
        />
      </div>
    </RegistryContext.Provider>,
  );
  await act(() => {
    useDiffPanelStore.getState().selectGitScope(context.threadRef, "unstaged");
  });
  await expect.element(draftBox).not.toBeInTheDocument();
});

it("lets a loaded file be commented on while the file of an unfinished comment fails to load", async () => {
  using context = setup("origin/orphan");
  const metadata = preview();
  const files = ["a.ts", "b.ts"].map((path) => ({
    path,
    previousPath: null,
    additions: 1,
    deletions: 1,
  }));
  const source = { ...metadata.sources[0]!, files };
  state.previews.set("main", Atom.make(AsyncResult.success({ ...metadata, sources: [source] })));
  const loaded = files.map((file) =>
    AsyncResult.success({
      ...source,
      files: [file],
      diff: `diff --git a/${file.path} b/${file.path}\n--- a/${file.path}\n+++ b/${file.path}\n@@ -1 +1 @@\n-old\n+new in ${file.path}\n`,
    }),
  );
  const patches = loaded.map((patch) =>
    Atom.make<AsyncResult.AsyncResult<ReviewDiffPreviewSource, Error>>(patch),
  );
  files.forEach((file, index) => state.patchByPath.set(file.path, patches[index]!));
  // The panel is closed while the patch fails; unheld, the atom would start over as loaded.
  context.registry.mount(patches[0]!);
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  const panel = () => (
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel
          threadRef={context.threadRef}
          composerDraftTarget={context.threadRef}
          workspaceMutationId={null}
          visible
        />
      </div>
    </RegistryContext.Provider>
  );
  await using screen = await render(panel());
  const draftBox = screen.getByRole("textbox", { name: "Draft review comment", exact: true });
  const comment = async (path: string) => {
    const line = screen.getByText(`new in ${path}`, { exact: true });
    await expect.element(line).toBeVisible();
    await userEvent.hover(line);
    const button = await vi.waitFor(() => {
      const found = [...screen.container.querySelectorAll("diffs-container")]
        .map((file) => file.shadowRoot?.querySelector<HTMLElement>("[data-utility-button]"))
        .find((candidate) => candidate);
      expect(found).toBeTruthy();
      return found!;
    });
    await userEvent.click(button);
  };
  await comment("a.ts");
  await userEvent.fill(draftBox, "Unfinished on a");

  await screen.rerender(<div />);
  await act(() => context.registry.set(patches[0]!, AsyncResult.fail(new Error("no patch"))));
  await screen.rerender(panel());
  await expect.element(screen.getByText("new in b.ts", { exact: true })).toBeVisible();
  await expect.element(draftBox).not.toBeInTheDocument();

  // Loading it again brings the comment back.
  await act(() => context.registry.set(patches[0]!, loaded[0]!));
  await expect.element(draftBox).toHaveValue("Unfinished on a");

  await screen.rerender(<div />);
  await act(() => context.registry.set(patches[0]!, AsyncResult.fail(new Error("no patch"))));
  await screen.rerender(panel());
  await comment("b.ts");
  await expect.element(draftBox).toHaveValue("");
});

it("hides Latest turn in the diff scope menu until a turn completes", async () => {
  using context = setup("origin/orphan");
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel
        threadRef={context.threadRef}
        composerDraftTarget={context.threadRef}
        workspaceMutationId={null}
        visible
      />
    </RegistryContext.Provider>,
  );

  const scopeButton = screen.getByRole("button", { name: "Diff scope: Changes" });
  await userEvent.click(scopeButton);
  await expect
    .element(page.getByRole("menuitemradio", { name: "Changes", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("menuitemradio", { name: "Latest turn", exact: true }))
    .not.toBeInTheDocument();

  await userEvent.keyboard("{Escape}");
  state.checkpoints = [
    {
      runId: RunId.make("run-1"),
      checkpointTurnCount: 1,
      checkpointRef: CheckpointRef.make("refs/t3/root-1"),
      status: "ready",
      files: [],
      assistantMessageId: null,
      completedAt: "2026-01-01T00:00:00Z",
    },
  ];
  await screen.rerender(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel
        threadRef={context.threadRef}
        composerDraftTarget={context.threadRef}
        workspaceMutationId={null}
        visible
      />
    </RegistryContext.Provider>,
  );

  await userEvent.click(scopeButton);
  const latestTurnItem = page.getByRole("menuitemradio", { name: "Latest turn", exact: true });
  await expect.element(latestTurnItem).toBeVisible();
  await userEvent.click(latestTurnItem);
  await expect
    .element(screen.getByRole("button", { name: "Diff scope: Latest turn" }))
    .toBeVisible();
});

it("reopens a sheet at the line it was left on in a file past the first batch", async () => {
  using context = setup("origin/orphan");
  const metadata = preview();
  const lines = Array.from(
    { length: 1000 },
    // The last line is taller than the panel.
    (_, index) =>
      `SELECT ${index + 1}${", wrapped".repeat(index === 999 ? 650 : (index % 6) * 6)};`,
  );
  const files = Array.from({ length: 6 }, (_, index) => ({
    path: `file-${index}.sql`,
    previousPath: null,
    additions: lines.length,
    deletions: 0,
  }));
  const source = { ...metadata.sources[0]!, files };
  state.previews.set("main", Atom.make(AsyncResult.success({ ...metadata, sources: [source] })));
  for (const file of files) {
    const { path } = file;
    state.patchByPath.set(
      path,
      Atom.make(
        AsyncResult.success({
          ...source,
          files: [file],
          diff: `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}\n`).join("")}`,
        }),
      ),
    );
  }
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  const panel = () => (
    <RegistryContext.Provider value={context.registry}>
      <RightPanelSheet open animationDurationMs={0} onClose={() => {}}>
        <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
          <DiffPanel
            threadRef={context.threadRef}
            composerDraftTarget={context.threadRef}
            workspaceMutationId={null}
            visible
          />
        </div>
      </RightPanelSheet>
    </RegistryContext.Provider>
  );
  const scroller = () => document.querySelector<HTMLElement>(".diff-render-surface")!;
  const savedLine = () => {
    const file = [...document.querySelectorAll("diffs-container")].find((item) =>
      item.shadowRoot?.querySelector("[data-title]")?.textContent?.includes("file-5.sql"),
    );
    return file?.shadowRoot?.querySelector('[data-line="1000"]') ?? null;
  };
  // From the edge of the sticky file header, or null while the line is not drawn.
  const lineOffset = () => {
    const row = savedLine();
    return row
      ? row.getBoundingClientRect().top - scroller().getBoundingClientRect().top - 32
      : null;
  };
  {
    await using _screen = await render(panel());
    await vi.waitFor(async () => {
      const offset = lineOffset();
      if (offset === null) scroller().scrollTop = scroller().scrollHeight;
      else if (offset !== -40) {
        // The panel saves its place on the scroll event; leaving before it saves the place before.
        const scrolled = new Promise((resolve) =>
          scroller().addEventListener("scroll", resolve, { once: true }),
        );
        scroller().scrollTop += offset + 40;
        await scrolled;
      }
      expect(offset).toBe(-40);
    });
  }
  await using _reopened = await render(panel());
  await vi.waitFor(() => {
    const offset = lineOffset();
    expect(offset).not.toBeNull();
    expect(Math.abs(offset!)).toBeLessThan(20);
  });
  // A scope change keeps the panel mounted and replaces only its viewer.
  await act(() => useDiffPanelStore.getState().selectGitScope(context.threadRef, "unstaged"));
  await vi.waitFor(() => expect(savedLine()).toBeNull());
  await act(() => useDiffPanelStore.getState().selectGitScope(context.threadRef, "branch"));
  await vi.waitFor(() => {
    const offset = lineOffset();
    expect(offset).not.toBeNull();
    expect(Math.abs(offset!)).toBeLessThan(20);
  });
});
