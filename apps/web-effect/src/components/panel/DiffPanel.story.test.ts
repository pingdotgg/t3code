import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, GitRefName, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type VcsStatusResult } from "@t3tools/contracts/git";
import * as Story from "effect/ui/testing/Story";
import { assert, it } from "@effect/vitest";
import * as Component from "effect/ui/Component";
import { vi } from "vite-plus/test";

import type { PatchFile } from "../../domain/patch.ts";
import { FilePatchMissingError, FilesRequestError } from "../../services/FilesApi.ts";
import { DiffPanelMessage, DiffPanelNoDeps, type DiffPanelProps } from "./DiffPanel.ts";
import { SaveDiffSelection } from "./diffSelection.ts";
import { DiffViewSession, DiffWhitespaceOverride, EMPTY_DIFF_VIEW_SESSION } from "./diffSession.ts";
import type { GitDiffPreview, ThreadDiffContext } from "./diffQueries.ts";

const props = {
  cwd: "/repo/codething-mvp",
  threadId: ThreadId.make("thread-diff"),
  turnCount: 1,
  environmentId: EnvironmentId.make("build-box"),
  timelineFiles: [],
  theme: "dark",
} as const;

// The session's whitespace toggle starts unset, following the client's setting. The thread's
// repositories and its folder's Git status stay unread unless a test is about them.
const start = (p: DiffPanelProps) =>
  Story.start(DiffPanelNoDeps, p)
    .shared(DiffWhitespaceOverride, null)
    .shared(DiffViewSession, EMPTY_DIFF_VIEW_SESSION)
    .keepPending("context")
    .keepPending("vcsStatus");

// apps/web's diffPanelStore (version 2) with only its menu's last scope.
const savedDefaultScope = (defaultScope: string) =>
  JSON.stringify({ state: { byThreadKey: {}, defaultScope }, version: 2 });

const argsOf = (
  s: {
    readonly current: {
      readonly queryInfo: () => ReadonlyArray<{ readonly name: string; readonly args: unknown }>;
    };
  },
  name: string,
) => s.current.queryInfo().find((info) => info.name === name)?.args;

it("the commit list and base refs load for the panel's environment while their menus are open", () => {
  const s = start(props);
  // The first diff read is not what this covers.
  s.keepPending("gitDiff");
  assert.isUndefined(argsOf(s, "commits"));
  assert.isUndefined(argsOf(s, "localRefs"));

  s.send(DiffPanelMessage.OpenedScopeMenu());
  assert.deepStrictEqual(argsOf(s, "commits"), {
    environmentId: props.environmentId,
    cwd: props.cwd,
    baseRef: "",
  });
  s.loaded("commits", { commits: [], truncated: false })
    .send(DiffPanelMessage.DismissedScopeMenu())
    .send(DiffPanelMessage.OpenedBasePicker());
  assert.isUndefined(argsOf(s, "commits"));
  // apps/web searches the server's local and remote refs apart, by what was typed.
  const refs = { environmentId: props.environmentId, cwd: props.cwd, query: "" };
  assert.deepStrictEqual(argsOf(s, "localRefs"), { ...refs, refKind: "local" });
  assert.deepStrictEqual(argsOf(s, "remoteRefs"), { ...refs, refKind: "remote" });
  s.loaded("localRefs", []).loaded("remoteRefs", []);
  s.send(DiffPanelMessage.UpdatedRefQuery({ value: " rel " }));
  assert.deepStrictEqual(argsOf(s, "localRefs"), { ...refs, refKind: "local", query: "rel" });
  s.loaded("localRefs", []).loaded("remoteRefs", []);
  // As the branch picker reads a search, "fix login" finds fix-login.
  s.send(DiffPanelMessage.UpdatedRefQuery({ value: "fix login" }));
  assert.deepStrictEqual(argsOf(s, "remoteRefs"), {
    ...refs,
    refKind: "remote",
    query: "fix-login",
  });
  s.loaded("localRefs", []).loaded("remoteRefs", []);
});

const file = (path: string, diffStr = `@@ ${path}`): PatchFile => ({
  path,
  previousPath: null,
  changeType: "modified",
  additions: 1,
  deletions: 0,
  diffStr,
});

const preview = (overrides: Partial<GitDiffPreview> = {}): GitDiffPreview => ({
  files: [file("src/a.ts")],
  truncated: false,
  patchesDeferred: false,
  fileStats: true,
  baseRef: "main",
  headRef: "feature",
  mergeBase: "abc123",
  completionToken: null,
  revision: "1",
  untrackedFailed: false,
  ...overrides,
});

const branch = {
  environmentId: props.environmentId,
  cwd: props.cwd,
  source: "branch-range",
  ignoreWhitespace: DEFAULT_CLIENT_SETTINGS.diffIgnoreWhitespace,
  baseRef: "",
  commitSha: "",
} as const;

it("the branch diff shows its tracked changes, then the untracked files that join them", () => {
  const s = start(props);
  assert.deepStrictEqual(argsOf(s, "gitDiff"), branch);
  assert.isUndefined(argsOf(s, "turnDiff"));

  s.loaded("gitDiff", preview({ completionToken: "token-1" }));
  assert.strictEqual(s.model.shownSelection, JSON.stringify([props.cwd, "branch", ""]));
  s.loaded("gitDiff", preview({ files: [file("src/a.ts"), file("src/new.ts")] })).expectNone();
  // A small diff carries its patches, so no file reads its own.
  assert.deepStrictEqual(argsOf(s, "patches"), []);
});

it("a panel off screen reads no diff, and reads it again once shown", () => {
  const s = start({ ...props, onScreen: false });
  assert.isUndefined(argsOf(s, "gitDiff"));
  s.props({ ...props });
  assert.deepStrictEqual(argsOf(s, "gitDiff"), branch);
});

it("a picked scope reads its own diff, and the refresh button reads it past the cache", () => {
  const s = start(props);
  s.loaded("gitDiff", preview());

  s.send(DiffPanelMessage.PickedScope({ scope: "unstaged" }));
  assert.deepStrictEqual(argsOf(s, "gitDiff"), { ...branch, source: "working-tree" });
  s.loaded("gitDiff", preview({ baseRef: null }));
  // Saving the picked scope is not what this covers.
  for (const pending of s.current.pending) s.keepPending(pending.command);

  s.send(DiffPanelMessage.PressedRefresh());
  const refresh = s.pending.find(({ command }) => command.name === "t3/panel/RefreshDiff");
  assert.deepStrictEqual(refresh?.command.args, { ...branch, source: "working-tree" });
});

it("a turn's diff is its checkpoint range", () => {
  const s = start({ ...props, turnCount: 3 });
  s.loaded("gitDiff", preview()).send(DiffPanelMessage.PickedScope({ scope: "turn:2" }));
  assert.isUndefined(argsOf(s, "gitDiff"));
  assert.deepStrictEqual(argsOf(s, "turnDiff"), {
    environmentId: props.environmentId,
    threadId: props.threadId,
    fromTurnCount: 1,
    toTurnCount: 2,
    ignoreWhitespace: DEFAULT_CLIENT_SETTINGS.diffIgnoreWhitespace,
  });
  s.loaded("turnDiff", { files: [file("src/a.ts")], raw: "", repositories: [] });
  assert.strictEqual(s.model.shownSelection, JSON.stringify([props.cwd, "turn:2", ""]));
});

it("a lazy diff reads the first patches, then the next ones as the list nears its end", () => {
  const s = start(props);
  const files = ["a", "b", "c", "d", "e", "f"].map((name) => file(`src/${name}.ts`, ""));
  s.loaded("gitDiff", preview({ files, patchesDeferred: true }));
  const patchArgs = (path: string) => ({
    ...branch,
    baseRef: "main",
    mergeBase: "abc123",
    path,
    previousPath: null,
    reviewChangeType: "",
    additions: 1,
    deletions: 0,
  });
  const paths = () =>
    (argsOf(s, "patches") as ReadonlyArray<{ readonly path: string }>).map(({ path }) => path);
  assert.deepStrictEqual(paths(), ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"]);

  s.keepPending("patches").send(DiffPanelMessage.ChangedBoundaryNear({ near: true }));
  // The first batch is still loading, so nothing more is asked for yet.
  assert.strictEqual(paths().length, 4);
  s.loadedMany(
    "patches",
    ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"].map((path) => ({
      args: patchArgs(path),
      value: { diffStr: `@@ ${path}`, truncated: false },
    })),
  );
  assert.deepStrictEqual(
    paths(),
    files.map(({ path }) => path),
  );

  // A failed patch reads again on retry.
  s.loadFailed("patches", patchArgs("src/e.ts"), new FilePatchMissingError({ path: "src/e.ts" }))
    .loaded("patches", patchArgs("src/f.ts"), { diffStr: "@@ f", truncated: false })
    .send(DiffPanelMessage.PressedRetryFilePatch({ path: "src/e.ts" }));
  assert.strictEqual(s.pending[0]?.command.name, "t3/panel/RetryFilePatch");
  assert.deepStrictEqual(s.pending[0]?.command.args, patchArgs("src/e.ts"));
});

it("a tool call's diff shows the timeline's edit, opened, without a read", () => {
  const edit = {
    id: "item-1",
    fileName: "src/a.ts",
    additions: 1,
    deletions: 0,
    diffStr: "@@ -1 +1,2 @@\n a\n+b\n",
    oldStr: "",
    newStr: "",
    status: "completed",
  };
  const s = start({ ...props, timelineFiles: [edit] });
  s.loaded("gitDiff", preview()).send(
    DiffPanelMessage.RequestedRevealFile({ path: "src/a.ts", scope: "tool-call:item-1" }),
  );
  assert.strictEqual(s.model.scope, "tool-call:item-1");
  assert.isUndefined(argsOf(s, "gitDiff"));
  assert.isUndefined(argsOf(s, "turnDiff"));
  // The edit is local, so its file is found and scrolled to at once.
  assert.strictEqual(s.model.revealPending, false);
  assert.strictEqual(s.model.jump?.key, "tool-call:item-1:src/a.ts");
  // Revealing the already-expanded file again jumps without rewriting its folds, as apps/web.
  const folds = s.model.collapsed;
  const jumpId = s.model.jump?.id ?? 0;
  const remembers = () =>
    s.current.pending.filter((pending) => pending.command.name === "DiffViewSession.set");
  for (const pending of remembers()) s.keepPending(pending.command);
  const remembered = remembers().length;
  s.send(DiffPanelMessage.RequestedRevealFile({ path: "src/a.ts", scope: "tool-call:item-1" }));
  assert.strictEqual(s.model.collapsed, folds);
  assert.strictEqual(s.model.jump?.id, jumpId + 1);
  assert.lengthOf(remembers(), remembered);

  // Rewinding the turn discards the edit, so the panel goes back to the branch, as apps/web.
  assert.notInclude(s.current.subscriptions(), "rewound-edit");
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.props((current) => ({ ...current, rewoundEdits: ["item-1"] }));
  assert.include(s.current.subscriptions(), "rewound-edit");
  s.subscription("rewound-edit", DiffPanelMessage.PickedScope({ scope: "branch" }));
  assert.strictEqual(s.model.scope, "branch");
  assert.notInclude(s.current.subscriptions(), "rewound-edit");
});

const status = (isRepo: boolean): VcsStatusResult => ({
  isRepo,
  hasPrimaryRemote: false,
  isDefaultRef: false,
  refName: GitRefName.make("main"),
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  hasUpstream: false,
  aheadCount: 0,
  behindCount: 0,
  pr: null,
});

const context = (overrides: Partial<ThreadDiffContext> = {}): ThreadDiffContext => ({
  projectId: null,
  projectTitle: "codething-mvp",
  worktreePath: null,
  tracksFolders: false,
  repositoryIdentity: null,
  changedRepositories: [],
  hasRepositoryChanges: false,
  ...overrides,
});

it("another repository's Git changes read from its folder, leaving the commit behind", () => {
  const s = start(props);
  s.loaded(
    "context",
    context({
      changedRepositories: [{ repositoryPath: "/repos/api", name: "api", cwd: "/repos/api" }],
    }),
  ).loaded("gitDiff", preview());
  s.send(DiffPanelMessage.PickedScope({ scope: "commit:abc1234" }));
  for (const pending of s.current.pending) s.keepPending(pending.command);
  s.keepPending("gitDiff").keepPending("commits");

  s.send(DiffPanelMessage.PickedGitRepository({ value: "/repos/api" }));
  // apps/web's repository switch: a commit of the one being left means nothing in the next.
  assert.strictEqual(s.model.scope, "branch");
  assert.deepStrictEqual(argsOf(s, "gitDiff"), { ...branch, cwd: "/repos/api" });
});

it("the repository picked while shown by default stays after another one changes, as apps/web (#66875)", () => {
  const api = { repositoryPath: "/repos/api", name: "api", cwd: "/repos/api" };
  const web = { repositoryPath: "/repos/web", name: "web", cwd: "/repos/web" };
  const s = start(props);
  s.loaded("vcsStatus", status(false))
    .loaded("context", context({ changedRepositories: [api, web] }))
    .loaded("gitDiff", preview());
  assert.deepStrictEqual(argsOf(s, "gitDiff"), { ...branch, cwd: api.cwd });

  s.send(DiffPanelMessage.PickedGitRepository({ value: api.repositoryPath }));
  assert.strictEqual(s.model.gitRepositoryPath, api.repositoryPath);
  assert.deepInclude(
    s.current.pending.map(({ command }) => command.name),
    "t3/diff/SaveDiffSelection",
  );
  for (const pending of s.current.pending) s.keepPending(pending.command);
  // The repository changed last leads the list, but the pick holds.
  s.loaded("context", context({ changedRepositories: [web, api] }));
  assert.deepStrictEqual(argsOf(s, "gitDiff"), { ...branch, cwd: api.cwd });
});

// A worktree thread of a project whose folder is no repository, holding one tracked worktree.
const worktreeProps = { ...props, cwd: "/wt/task/app" } as const;
const apiTaskFolder = {
  taskFolder: {
    root: "/wt/task",
    projectId: ProjectId.make("proj-1"),
    projectRoot: "/project",
    anchor: "/wt/task/app",
    projectPath: "/wt/task/app",
    projectIsWorktree: false,
    repositories: [{ repositoryPath: "/project/api", worktreePath: "/wt/task/api", name: "api" }],
  },
  folders: null,
};
const listing = {
  environmentId: props.environmentId,
  projectId: ProjectId.make("proj-1"),
  worktreePath: "/wt/task/app",
};
const worktreeContext = () =>
  context({ projectId: ProjectId.make("proj-1"), worktreePath: "/wt/task/app" });
const pendingNames = (s: {
  readonly current: {
    readonly pending: ReadonlyArray<{ readonly command: { readonly name: string } }>;
  };
}) => s.current.pending.map(({ command }) => command.name);

it("a tracked repository's Changes waits for its worktree listing, and Refresh retries a failed one, as apps/web", () => {
  const s = start(worktreeProps);
  s.loaded("vcsStatus", status(false)).loaded("context", worktreeContext());
  // apps/web lists a worktree thread's task folder whether or not the project tracks folders.
  assert.deepStrictEqual(argsOf(s, "reachable"), listing);
  s.keepPending("reachable").send(
    DiffPanelMessage.RequestedOpenChanges({ repositoryPath: "/project/api", scope: "branch" }),
  );
  for (const pending of s.current.pending) s.keepPending(pending.command);
  assert.strictEqual(s.model.gitRepositoryPath, "/project/api");
  // Reading the thread's folder meanwhile would show the wrong checkout.
  assert.isUndefined(argsOf(s, "gitDiff"));

  s.loadFailed(
    "reachable",
    new FilesRequestError({ operation: "taskFolder", target: "/wt/task/app", cause: "no git" }),
  );
  assert.isUndefined(argsOf(s, "gitDiff"));
  assert.strictEqual(s.model.scope, "branch");
  s.send(DiffPanelMessage.PressedRefresh());
  assert.include(pendingNames(s), "t3/panel/RetryRepositoryListing");
  for (const pending of s.current.pending) s.keepPending(pending.command);

  s.loaded("reachable", apiTaskFolder);
  assert.deepStrictEqual(argsOf(s, "gitDiff"), { ...branch, cwd: "/wt/task/api" });
});

it("a Changes row opens its checkout, keeping a base only there; the thread folder's opens the default scope", () => {
  const s = start(worktreeProps);
  s.loaded("vcsStatus", status(true))
    .loaded("context", worktreeContext())
    .loaded("reachable", {
      ...apiTaskFolder,
      taskFolder: { ...apiTaskFolder.taskFolder, projectIsWorktree: true },
    })
    .loaded("gitDiff", preview());
  // Saving the selection is not what this covers.
  const keepSaves = () => {
    for (const pending of s.current.pending) s.keepPending(pending.command);
  };
  s.send(
    DiffPanelMessage.RequestedOpenChanges({ repositoryPath: "/project/api", scope: "unstaged" }),
  );
  assert.strictEqual(s.model.scope, "unstaged");
  assert.deepStrictEqual(argsOf(s, "gitDiff"), {
    ...branch,
    cwd: "/wt/task/api",
    source: "working-tree",
  });
  s.loaded("gitDiff", preview({ baseRef: null }));
  keepSaves();

  // A base picked in the repository is saved with it, and stays when its row opens it again.
  s.send(DiffPanelMessage.PickedBaseRef({ ref: "dev" }));
  const saved = s.current.pending.findLast(
    ({ command }) => command.name === "t3/diff/SaveDiffSelection",
  );
  assert.deepInclude(saved?.command.args, { baseRef: "dev", gitRepository: "/project/api" });
  s.loaded("gitDiff", preview());
  keepSaves();
  s.send(
    DiffPanelMessage.RequestedOpenChanges({ repositoryPath: "/project/api", scope: "branch" }),
  );
  assert.strictEqual(s.model.baseOverride, "dev");
  keepSaves();

  // The thread's folder: its default scope, and no base carried from the repository.
  s.send(DiffPanelMessage.RequestedOpenChanges({ repositoryPath: null, scope: "unstaged" }));
  assert.strictEqual(s.model.scope, "branch");
  assert.strictEqual(s.model.baseOverride, "");
  assert.isNull(s.model.gitRepositoryPath);
  assert.deepStrictEqual(argsOf(s, "gitDiff"), { ...branch, cwd: worktreeProps.cwd });
  s.loaded("gitDiff", preview());
  keepSaves();
});

it("the same file folds apart in two checkouts, as apps/web keys folds by repository", () => {
  const s = start(worktreeProps);
  s.loaded("vcsStatus", status(true))
    .loaded("context", worktreeContext())
    .loaded("reachable", {
      ...apiTaskFolder,
      taskFolder: { ...apiTaskFolder.taskFolder, projectIsWorktree: true },
    })
    .loaded("gitDiff", preview());
  const keep = () => {
    for (const pending of s.current.pending) s.keepPending(pending.command);
  };
  s.send(DiffPanelMessage.ToggledCollapseAll());
  keep();
  const threadFolds = { ...s.model.collapsed };
  assert.lengthOf(Object.keys(threadFolds), 1);

  s.send(
    DiffPanelMessage.RequestedOpenChanges({ repositoryPath: "/project/api", scope: "branch" }),
  );
  s.loaded("gitDiff", preview());
  keep();
  s.send(DiffPanelMessage.ToggledCollapseAll());
  keep();
  // The api checkout's src/a.ts got a fold of its own; the thread folder's kept its state.
  assert.lengthOf(Object.keys(s.model.collapsed), 2);
  assert.deepInclude(s.model.collapsed, threadFolds);
});

it("a base picked in the checkout a plain folder shows by default is saved with that checkout, as apps/web", () => {
  const s = start(worktreeProps);
  s.loaded("vcsStatus", status(false))
    .loaded("context", worktreeContext())
    .loaded("reachable", apiTaskFolder)
    .loaded("gitDiff", preview());
  assert.isNull(s.model.gitRepositoryPath);
  s.send(DiffPanelMessage.PickedBaseRef({ ref: "origin/orphan" }));
  const saved = s.current.pending.findLast(
    ({ command }) => command.name === "t3/diff/SaveDiffSelection",
  );
  assert.deepInclude(saved?.command.args, {
    baseRef: "origin/orphan",
    gitRepository: "/project/api",
  });
  assert.deepStrictEqual(argsOf(s, "gitDiff"), {
    ...branch,
    cwd: "/wt/task/api",
    baseRef: "origin/orphan",
  });
  s.loaded("gitDiff", preview());
  for (const pending of s.current.pending) s.keepPending(pending.command);
});

it("a plain folder holding tracked repositories shows only its turns", () => {
  const s = start({ ...props, turnCount: 2 });
  s.loaded("vcsStatus", status(false)).loaded("context", context({ hasRepositoryChanges: true }));
  assert.strictEqual(s.model.scope, "turn:2");
  assert.isUndefined(argsOf(s, "gitDiff"));
  assert.deepStrictEqual(argsOf(s, "turnDiff"), {
    environmentId: props.environmentId,
    threadId: props.threadId,
    fromTurnCount: 1,
    toTurnCount: 2,
    ignoreWhitespace: DEFAULT_CLIENT_SETTINGS.diffIgnoreWhitespace,
  });
});

it("a commit opened from a link is the tab's remembered selection, as apps/web selectCommit", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const s = start(props);
  s.loaded("gitDiff", preview()).send(
    DiffPanelMessage.RequestedRevealFile({ path: "", scope: `commit:${sha}` }),
  );
  assert.strictEqual(s.model.scope, `commit:${sha}`);
  assert.strictEqual(s.model.revealPending, false);
  assert.deepInclude(
    s.current.pending.map(({ command }) => ({ name: command.name, args: command.args })),
    {
      name: "t3/diff/SaveDiffSelection",
      args: {
        environmentId: props.environmentId,
        threadId: props.threadId,
        scope: `commit:${sha}`,
        baseRef: "",
        repository: "",
        gitRepository: null,
        file: null,
        runs: {},
      },
    },
  );
});

it("a thread's Diff opens on the selection apps/web's store keeps for it", () => {
  const threadKey = scopedThreadKey({
    environmentId: props.environmentId,
    threadId: props.threadId,
  });
  // As apps/web's diffPanelStore saves it (version 2).
  const values = new Map([
    [
      "t3code:diff-panel-state:v1",
      JSON.stringify({
        state: {
          byThreadKey: { [threadKey]: { kind: "unstaged" } },
          branchBaseRefByThreadKey: { [threadKey]: "origin/release" },
          gitRepositoryPathByThreadKey: {},
        },
        version: 2,
      }),
    ],
  ]);
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => values.get(key) ?? null } });
  try {
    const s = start(props);
    s.keepPending("gitDiff");
    assert.strictEqual(s.model.scope, "unstaged");
    assert.strictEqual(s.model.baseOverride, "origin/release");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("a turn apps/web saved with a reveal id string still opens, as apps/web (#68498)", () => {
  const threadKey = scopedThreadKey({
    environmentId: props.environmentId,
    threadId: props.threadId,
  });
  // apps/web now names each file reveal with a UUID; older saves hold a number.
  const values = new Map([
    [
      "t3code:diff-panel-state:v1",
      JSON.stringify({
        state: {
          byThreadKey: {
            [threadKey]: {
              kind: "turn",
              turnId: "run-2",
              filePath: "src/app.ts",
              revealRequestId: "0b6c2f6e-4d1a-4c55-9d0e-2a3c1f7e9b10",
            },
          },
          branchBaseRefByThreadKey: {},
          gitRepositoryPathByThreadKey: {},
        },
        version: 2,
      }),
    ],
  ]);
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => values.get(key) ?? null } });
  try {
    const s = start(props);
    s.keepPending("gitDiff");
    assert.strictEqual(s.model.pendingRun, "run-2");
    // Its picked file is the tree's selection again, as apps/web's selectedFilePath.
    assert.strictEqual(s.model.treeSelected, "src/app.ts");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("a turn apps/web kept by its run shows once the turns load, else the latest turn", () => {
  const threadKey = scopedThreadKey({
    environmentId: props.environmentId,
    threadId: props.threadId,
  });
  const values = new Map([
    [
      "t3code:diff-panel-state:v1",
      JSON.stringify({
        state: {
          byThreadKey: {
            [threadKey]: { kind: "turn", turnId: "run-2", filePath: null, revealRequestId: 0 },
          },
          branchBaseRefByThreadKey: {},
          gitRepositoryPathByThreadKey: {},
        },
        version: 2,
      }),
    ],
  ]);
  const turns = [
    { count: 3, completedAt: "2026-12-01T03:00:00.000Z", runId: "run-3" },
    { count: 2, completedAt: "2026-12-01T02:00:00.000Z", runId: "run-2" },
  ];
  const opened = (kept: ReadonlyArray<(typeof turns)[number]>) => {
    vi.stubGlobal("window", {
      localStorage: { getItem: (key: string) => values.get(key) ?? null },
    });
    try {
      const s = start(props);
      s.keepPending("gitDiff");
      assert.strictEqual(s.model.pendingRun, "run-2");
      // The turn is placed when the turns load.
      s.send(DiffPanelMessage.ObservedTurns({ turns: kept }));
      return s;
    } finally {
      vi.unstubAllGlobals();
    }
  };
  const shown = opened(turns);
  assert.strictEqual(shown.model.scope, "turn:2");
  assert.isNull(shown.model.pendingRun);
  assert.deepInclude(
    shown.current.pending.map(({ command }) => ({ name: command.name, args: command.args })),
    {
      name: "t3/diff/SaveDiffSelection",
      args: {
        environmentId: props.environmentId,
        threadId: props.threadId,
        scope: "turn:2",
        baseRef: "",
        repository: "",
        gitRepository: null,
        file: null,
        runs: { "3": "run-3", "2": "run-2" },
      },
    },
  );
  // apps/web's reconcileTurnSelection: a run no longer checkpointed gives way to the latest.
  assert.strictEqual(opened([turns[0]!]).model.scope, "turn:3");
  // A revert that discarded every turn leaves the turn for the branch, as apps/web.
  const reverted = opened([]);
  assert.strictEqual(reverted.model.scope, "branch");
  assert.isNull(reverted.model.pendingRun);
  const live = opened(turns);
  live.keepPending("turnDiff");
  for (const pending of live.current.pending) live.keepPending(pending.command);
  live
    .resolve(SaveDiffSelection, Component.noop)
    .send(DiffPanelMessage.ObservedTurns({ turns: [] }));
  assert.strictEqual(live.model.scope, "branch");
});

it("the scope picked last in the menu opens threads without their own pick, as apps/web (#53158)", () => {
  const s = start(props);
  s.keepPending("gitDiff");
  s.send(DiffPanelMessage.PickedScope({ scope: "latest", fromMenu: true }));
  assert.strictEqual(s.model.scope, "turn:1");
  assert.deepInclude(
    s.current.pending.map(({ command }) => ({ name: command.name, args: command.args })),
    {
      name: "t3/diff/SaveDiffDefaultScope",
      args: { scope: "latest-turn" },
    },
  );
  for (const pending of s.current.pending) s.keepPending(pending.command);

  const values = new Map([["t3code:diff-panel-state:v1", savedDefaultScope("latest-turn")]]);
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => values.get(key) ?? null } });
  try {
    const other = start({ ...props, threadId: ThreadId.make("thread-other"), turnCount: 3 });
    other.keepPending("turnDiff");
    assert.strictEqual(other.model.scope, "turn:3");
    // Without a turn yet, the latest turn falls back to the branch.
    const fresh = start({ ...props, threadId: ThreadId.make("thread-fresh"), turnCount: 0 });
    fresh.keepPending("gitDiff");
    assert.strictEqual(fresh.model.scope, "branch");
    values.set("t3code:diff-panel-state:v1", savedDefaultScope("unstaged"));
    const uncommitted = start({ ...props, threadId: ThreadId.make("thread-uncommitted") });
    uncommitted.keepPending("gitDiff");
    assert.strictEqual(uncommitted.model.scope, "unstaged");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("the default Latest turn follows a newer turn while the panel stays open, as apps/web (#53158)", () => {
  const values = new Map([["t3code:diff-panel-state:v1", savedDefaultScope("latest-turn")]]);
  vi.stubGlobal("window", { localStorage: { getItem: (key: string) => values.get(key) ?? null } });
  try {
    const s = start({ ...props, threadId: ThreadId.make("thread-follow") });
    s.keepPending("turnDiff");
    assert.strictEqual(s.model.scope, "turn:1");
    assert.include(s.subscriptions, "follow-latest-turn:1");
    s.send(DiffPanelMessage.ObservedLatestTurn({ count: 2 }));
    assert.strictEqual(s.model.scope, "turn:2");
    s.keepPending("turnDiff");
    // A scope the reader picks stays put.
    s.send(DiffPanelMessage.PickedScope({ scope: "turn:1" }));
    for (const pending of s.current.pending) s.keepPending(pending.command);
    s.keepPending("turnDiff");
    assert.isFalse(s.subscriptions.some((key) => key.startsWith("follow-latest-turn")));
    s.send(DiffPanelMessage.ObservedLatestTurn({ count: 3 }));
    assert.strictEqual(s.model.scope, "turn:1");
  } finally {
    vi.unstubAllGlobals();
  }
});
