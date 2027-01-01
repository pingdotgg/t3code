import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  NodeId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { VcsStatusResult } from "@t3tools/contracts/git";
import type {
  OrchestrationV2Checkpoint,
  OrchestrationV2CheckpointScope,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { deriveThreadCheckpointSummaries } from "./threadCheckpoints.ts";
import {
  addableTaskFolderRepositories,
  deriveTurnRepositoryChanges,
  repositoryCheckpointScopeIds,
  repositoryFilePath,
  repositorySectionForPath,
  repositorySectionSummary,
  resolveThreadGitCheckout,
  reviewRepositoryChoices,
  reviewSectionForRepository,
  resolveWorktreeRepositorySelection,
  rewindFileRestore,
  THREAD_REPOSITORY_SECTIONS_VISIBLE,
  isRelativePathInsideFolder,
  threadChangedRepositories,
  threadGitRepositories,
  threadRepositoryScopes,
  threadRepositorySections,
  turnDiffSections,
  worktreeRepositoryChoices,
} from "./threadRepositories.ts";

const now = DateTime.makeUnsafe("2026-11-10T00:00:00.000Z");
const rootScopeId = CheckpointScopeId.make("scope-root");

function scope(
  id: string,
  cwd: string,
  repository?: { readonly label?: string; readonly path?: string },
): OrchestrationV2CheckpointScope {
  return {
    id: CheckpointScopeId.make(id),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: NodeId.make("node"),
    parentScopeId: repository === undefined ? null : rootScopeId,
    providerThreadId: null,
    kind: repository === undefined ? "root_run" : "manual",
    ordinalWithinParent: 0,
    advancesAppRunCount: repository === undefined,
    cwd,
    ...(repository?.label === undefined ? {} : { label: repository.label }),
    ...(repository === undefined ? {} : { repositoryPath: repository.path ?? cwd }),
    createdAt: now,
  };
}

function checkpoint(
  id: string,
  scopeId: string,
  ordinal: number,
  overrides: Partial<OrchestrationV2Checkpoint> = {},
): OrchestrationV2Checkpoint {
  return {
    id: CheckpointId.make(id),
    threadId: ThreadId.make("thread"),
    scopeId: CheckpointScopeId.make(scopeId),
    runId: RunId.make(`run-${ordinal}`),
    nodeId: NodeId.make("node"),
    parentCheckpointId: null,
    ordinalWithinScope: ordinal,
    appRunOrdinal: null,
    ref: CheckpointRef.make(`refs/t3/${id}`),
    status: "ready",
    files: [],
    capturedAt: now,
    ...overrides,
  };
}

const file = (path: string, additions = 1, deletions = 0) => ({
  path,
  kind: "modified",
  additions,
  deletions,
});

const scopes = [
  scope("scope-root", "/work/wrapper"),
  scope("scope-web", "/work/wrapper/web", { label: "web" }),
  scope("scope-api", "/work/wrapper/services/api", { label: "api" }),
  scope("scope-shared", "/work/shared", { label: "api" }),
];

// A plain wrapper folder: the thread's own checkpoint is missing on every turn.
const checkpoints = [
  checkpoint("root-1", "scope-root", 1, { status: "missing", appRunOrdinal: 1 }),
  checkpoint("api-0", "scope-api", 0, { runId: null }),
  checkpoint("api-1", "scope-api", 1, { files: [file("src/index.ts", 4, 2)] }),
  checkpoint("web-0", "scope-web", 0, { runId: null, status: "missing" }),
  checkpoint("web-1", "scope-web", 1),
  checkpoint("root-2", "scope-root", 2, { status: "missing", appRunOrdinal: 2 }),
  checkpoint("shared-1", "scope-shared", 1, { runId: null }),
  checkpoint("shared-2", "scope-shared", 2, {
    files: [file("a.ts")],
    filesTotal: { count: 300, additions: 900, deletions: 30 },
  }),
];

describe("threadRepositoryScopes", () => {
  it("lists repository scopes by name, then path, relative to the thread's folder", () => {
    expect(
      threadRepositoryScopes({ checkpointScopes: scopes }).map((entry) => [
        entry.name,
        entry.relativePath,
        entry.cwd,
      ]),
    ).toEqual([
      ["api", "../shared", "/work/shared"],
      ["api", "services/api", "/work/wrapper/services/api"],
      ["web", "web", "/work/wrapper/web"],
    ]);
    expect([...repositoryCheckpointScopeIds(scopes)]).toEqual([
      "scope-web",
      "scope-api",
      "scope-shared",
    ]);
  });
});

describe("threadRepositorySections", () => {
  const changed = threadChangedRepositories({ checkpoints, checkpointScopes: scopes });

  it("puts pins first, drops the thread's own folder, and folds the rest away", () => {
    const pinned = [
      { repositoryPath: "/work/wrapper/docs", name: "docs" },
      { repositoryPath: "/work/wrapper/web", name: "web" },
      { repositoryPath: "/work/wrapper", name: "wrapper" },
    ];
    const sections = threadRepositorySections({
      changed,
      pinned,
      threadCwd: "/work/wrapper",
      showAll: false,
    });
    expect(sections.visible.map((section) => [section.key, section.origin])).toEqual([
      ["/work/wrapper/docs", "pinned"],
      ["/work/wrapper/web", "pinned"],
      ["/work/shared", "changed"],
      ["/work/wrapper/services/api", "changed"],
    ]);
    expect(sections.hidden).toEqual([]);
    // A thread that reaches no tracked repository lists what it changed, and no pin.
    expect(
      threadRepositorySections({
        changed,
        pinned,
        threadCwd: "/work/wrapper",
        showAll: false,
        reachesTracked: false,
      }).visible.map((section) => section.origin),
    ).toEqual(["changed", "changed", "changed"]);

    const many = Array.from({ length: THREAD_REPOSITORY_SECTIONS_VISIBLE + 2 }, (_, index) => ({
      repositoryPath: `/work/extra-${index}`,
      name: `extra-${index}`,
    }));
    const folded = threadRepositorySections({
      changed: [],
      pinned: many,
      threadCwd: null,
      showAll: false,
    });
    expect(folded.visible).toHaveLength(THREAD_REPOSITORY_SECTIONS_VISIBLE);
    expect(folded.hidden.map((section) => section.name)).toEqual(["extra-4", "extra-5"]);
    expect(
      threadRepositorySections({ changed: [], pinned: many, threadCwd: null, showAll: true })
        .visible,
    ).toHaveLength(many.length);
  });

  it("offers Git changes of every repository a thread reaches, changed ones first", () => {
    const changed = [{ repositoryPath: "/work/web", name: "web", cwd: "/work/web" }];
    const folders = [
      { path: "/work", name: "work", state: "git" as const },
      { path: "/work/api", name: "api", state: "git" as const },
      { path: "/work/web", name: "web", state: "git" as const },
      { path: "/work/notes", name: "notes", state: "plain" as const },
    ];
    expect(
      threadGitRepositories({ changed, taskFolder: null, folders, threadCwd: "/work" }),
    ).toEqual([...changed, { repositoryPath: "/work/api", name: "api", cwd: "/work/api" }]);
    // A worktree thread reads its own checkouts, never the shared ones.
    expect(
      threadGitRepositories({
        changed: [...changed, { repositoryPath: "/work/api", name: "api", cwd: "/work/api" }],
        taskFolder: {
          repositories: [{ repositoryPath: "/work/api", worktreePath: "/wt/api", name: "api" }],
        },
        folders,
        threadCwd: "/wt",
      }),
    ).toEqual([{ repositoryPath: "/work/api", name: "api", cwd: "/wt/api" }]);
  });

  it("drops the previous checkout from live changes and details after a worktree handoff", () => {
    const projection = {
      checkpoints,
      checkpointScopes: [
        ...scopes,
        scope("scope-current", "/wt/task/vendor", {}),
        scope("scope-other", "/wt/task-old/vendor", {}),
      ],
    };
    const current = { threadCwd: "/wt/task", isWorktree: true, taskFolder: null };
    const checkout = resolveThreadGitCheckout({
      ...current,
      projection,
      folders: null,
      threadFolderIsRepo: true,
      repositoryPath: "/work/wrapper/web",
      isPending: false,
      discoveryError: null,
    });
    expect(checkout.gitCwd).toBe("/wt/task");
    expect(checkout.gitRepositories.map((repo) => repo.cwd)).toEqual(["/wt/task/vendor"]);
    const sections = threadRepositorySections({
      ...current,
      changed: threadChangedRepositories(projection),
      pinned: [{ repositoryPath: "/work/shared", name: "shared" }],
      reachesTracked: false,
      showAll: true,
    });
    expect(sections.visible.map((repo) => repo.cwd)).toEqual(["/wt/task/vendor"]);
    expect(
      threadRepositoryScopes(projection).some((repo) => repo.cwd === "/work/wrapper/web"),
    ).toBe(true);
  });

  it("reviews an explicitly chosen tracked checkout even before a turn changes it", () => {
    const input = {
      discoveryError: null,
      projection: null,
      threadCwd: "/work",
      threadFolderIsRepo: false,
      repositoryPath: "/work/tracks",
      folders: [
        { path: "/work/engine", name: "engine", state: "git" },
        { path: "/work/tracks", name: "tracks", state: "git" },
      ],
      taskFolder: null,
      isPending: false,
    } as const;
    expect(
      resolveThreadGitCheckout({ ...input, folders: null, isPending: true }).gitCwd,
    ).toBeNull();
    const checkout = resolveThreadGitCheckout(input);
    expect(checkout.gitCwd).toBe("/work/tracks");
    expect(
      reviewRepositoryChoices(checkout, "Project").map((choice) => [choice.name, choice.selected]),
    ).toEqual([
      ["engine", false],
      ["tracks", true],
    ]);
    const root = resolveThreadGitCheckout({
      ...input,
      threadFolderIsRepo: true,
      repositoryPath: null,
    });
    expect(root.gitCwd).toBe("/work");
    expect(reviewRepositoryChoices(root, "Project")[0]?.selected).toBe(true);
    const section = { id: "git:working-tree", kind: "working-tree", title: "Uncommitted" };
    expect(reviewSectionForRepository(section, checkout.gitRepository).title).toContain(
      "/work/tracks",
    );
    expect(reviewSectionForRepository(section, checkout.gitRepository).id).not.toBe(
      reviewSectionForRepository(section, checkout.gitRepositories[0]!).id,
    );
    const turn = { id: "turn:1", kind: "turn", title: "Turn 1" };
    expect(reviewSectionForRepository(turn, checkout.gitRepository)).toBe(turn);
  });

  it("lists a task folder's worktrees, changed first, and never a shared checkout", () => {
    const taskFolder = {
      root: "/wt/task",
      projectRoot: "/work/wrapper",
      repositories: [
        { repositoryPath: "/work/wrapper/docs", worktreePath: "/wt/task/docs", name: "docs" },
        { repositoryPath: "/work/wrapper/web", worktreePath: "/wt/task/web", name: "web" },
        {
          repositoryPath: "/work/wrapper/services/api",
          worktreePath: "/wt/task/services/api",
          name: "api",
        },
      ],
    };
    const submodule = {
      scopeId: CheckpointScopeId.make("scope:lib"),
      name: "lib",
      repositoryPath: "/work/wrapper/web/vendor/lib",
      cwd: "/wt/task/web/vendor/lib",
    };
    const sections = threadRepositorySections({
      // `/work/shared` is changed but has no worktree in the task folder.
      changed: [...changed, submodule],
      pinned: [{ repositoryPath: "/work/wrapper/cli", name: "cli" }],
      threadCwd: "/wt/task",
      showAll: false,
      taskFolder,
    });
    expect(sections.visible.map((section) => [section.key, section.cwd, section.origin])).toEqual([
      ["/work/wrapper/services/api", "/wt/task/services/api", "worktree"],
      ["/work/wrapper/web", "/wt/task/web", "worktree"],
      ["/work/wrapper/docs", "/wt/task/docs", "worktree"],
      // A submodule the thread changed inside one of its worktrees.
      ["/work/wrapper/web/vendor/lib", "/wt/task/web/vendor/lib", "changed"],
    ]);
    expect(
      threadRepositorySections({
        changed,
        pinned: [],
        threadCwd: "/wt/task",
        showAll: false,
        taskFolder: { root: "/wt/task", repositories: [] },
      }).visible,
    ).toEqual([]);

    expect(
      addableTaskFolderRepositories({
        taskFolder,
        folders: [
          { path: "/work/wrapper", name: "wrapper", state: "git" },
          { path: "/work/wrapper/docs", name: "docs", state: "git" },
          { path: "/work/wrapper/notes", name: "notes", state: "plain" },
          { path: "/work/shared", name: "shared", state: "git" },
        ],
      }),
    ).toEqual([{ repositoryPath: "/work/shared", name: "shared" }]);
  });
});

describe("rewindFileRestore", () => {
  const projection = { checkpointScopes: scopes, checkpoints };
  const missingRoot = (appRunOrdinal: number | null) =>
    ({ status: "missing", appRunOrdinal }) as const;
  const linkedProjectFolder = { projectIsWorktree: false };

  it.each([
    {
      why: "a ready snapshot restores every file",
      checkpoint: { status: "ready", appRunOrdinal: 1 } as const,
      taskFolder: null,
      restores: "files",
    },
    {
      why: "a linked project folder restores a repository's own checkpoint",
      checkpoint: missingRoot(1),
      taskFolder: linkedProjectFolder,
      restores: "repositories",
    },
    {
      why: "the thread start restores a repository's baseline",
      checkpoint: missingRoot(null),
      taskFolder: linkedProjectFolder,
      restores: "repositories",
    },
    {
      why: "no repository changed after the target",
      checkpoint: missingRoot(3),
      taskFolder: linkedProjectFolder,
      restores: null,
    },
    {
      why: "a worktree project folder needs its own snapshot",
      checkpoint: missingRoot(1),
      taskFolder: { projectIsWorktree: true },
      restores: null,
    },
  ])("$why", ({ checkpoint: target, taskFolder, restores }) => {
    expect(rewindFileRestore({ projection, checkpoint: target, taskFolder })).toBe(restores);
  });
});

describe("isRelativePathInsideFolder", () => {
  it.each([
    ["api", undefined, true],
    ["../api", undefined, false],
  ])("%j relative to %j is inside: %j", (relativePath, folder, inside) => {
    expect(isRelativePathInsideFolder(relativePath, folder)).toBe(inside);
  });
});

describe("worktree repository selection", () => {
  const folders = [
    { path: "/work/wrapper/web", name: "web", state: "git" },
    { path: "/work/wrapper/services/api", name: "api", state: "git" },
    { path: "/work/wrapper/notes", name: "notes", state: "plain" },
    { path: "/work/wrapper/scratch", name: "scratch", state: "git", hasCommits: false },
    { path: "/work/shared", name: "shared", state: "git" },
  ] as const;
  const choices = worktreeRepositoryChoices({ folders, projectRoot: "/work/wrapper" });

  it("offers tracked Git folders with their place inside the project folder", () => {
    expect(choices).toEqual([
      { repositoryPath: "/work/wrapper/web", name: "web", relativePath: "web" },
      { repositoryPath: "/work/wrapper/services/api", name: "api", relativePath: "services/api" },
      { repositoryPath: "/work/shared", name: "shared" },
    ]);
  });

  it("takes every repository by default and sends nothing until the user chooses", () => {
    expect(resolveWorktreeRepositorySelection({ choices, chosen: undefined })).toEqual({
      selected: ["/work/wrapper/web", "/work/wrapper/services/api", "/work/shared"],
      label: "All repositories",
      needsChoice: false,
      strategyRepositories: undefined,
    });
  });

  it("sends the chosen repositories the project still tracks, and an empty choice as none", () => {
    expect(
      resolveWorktreeRepositorySelection({
        choices,
        chosen: ["/work/shared", "/work/untracked", "/work/wrapper/web"],
      }),
    ).toMatchObject({
      label: "2 repositories",
      strategyRepositories: [{ path: "/work/wrapper/web" }, { path: "/work/shared" }],
    });
    expect(resolveWorktreeRepositorySelection({ choices, chosen: [] })).toMatchObject({
      label: "No repositories",
      needsChoice: false,
      strategyRepositories: [],
    });
  });
});

describe("deriveTurnRepositoryChanges", () => {
  it("groups each run's repository checkpoints and marks a repository without a baseline", () => {
    const byRun = deriveTurnRepositoryChanges({ checkpoints, checkpointScopes: scopes });
    expect([...byRun.keys()]).toEqual(["run-1", "run-2"]);
    expect(byRun.get(RunId.make("run-1"))).toEqual([
      {
        scopeId: "scope-api",
        name: "api",
        repositoryPath: "/work/wrapper/services/api",
        cwd: "/work/wrapper/services/api",
        relativePath: "services/api",
        files: [file("src/index.ts", 4, 2)],
        baselineMissing: false,
      },
      {
        scopeId: "scope-web",
        name: "web",
        repositoryPath: "/work/wrapper/web",
        cwd: "/work/wrapper/web",
        relativePath: "web",
        files: [],
        baselineMissing: true,
      },
    ]);
  });
});

describe("turn changes", () => {
  const summaries = deriveThreadCheckpointSummaries({
    checkpoints,
    checkpointScopes: scopes,
    messages: [],
  });

  it("attaches repositories to the thread's own turn summary and no summary of their own", () => {
    expect(summaries.map((summary) => [summary.runId, summary.status])).toEqual([
      ["run-1", "missing"],
      ["run-2", "missing"],
    ]);
    expect(summaries[0]!.repositories?.map((repository) => repository.name)).toEqual([
      "api",
      "web",
    ]);
  });
});

describe("turnDiffSections", () => {
  const sections = turnDiffSections(
    {
      diff: "diff --git a/README.md b/README.md\n",
      repositories: [
        { name: "api", repositoryPath: "/work/api", relativePath: "api", diff: "diff api\n" },
        { name: "empty", repositoryPath: "/work/empty", relativePath: "empty", diff: "" },
        {
          name: "api-client",
          repositoryPath: "/work/api/client",
          relativePath: "api/client",
          diff: "diff client\n",
        },
        { name: "shared", repositoryPath: "/shared", relativePath: "../shared", diff: "diff s\n" },
      ],
    },
    "wrapper",
  );

  it("puts the thread folder first and drops empty patches", () => {
    expect(sections.map(({ key, name, relativePath }) => [key, name, relativePath])).toEqual([
      [".", "wrapper", ""],
      ["/work/api", "api", "api"],
      ["/work/api/client", "api-client", "api/client"],
      ["/shared", "shared", "../shared"],
    ]);
    expect(turnDiffSections({ diff: "" }, "wrapper")).toEqual([]);
    expect(turnDiffSections({ diff: "", repositories: [] }, "wrapper")).toEqual([]);
  });

  it("maps a thread-relative path back to the innermost repository", () => {
    expect(repositoryFilePath("api/client", "src/a.ts")).toBe("api/client/src/a.ts");
    expect(repositoryFilePath("", "src/a.ts")).toBe("src/a.ts");
    const match = repositorySectionForPath(sections, "api/client/src/a.ts");
    expect([match?.section.name, match?.path]).toEqual(["api-client", "src/a.ts"]);
    expect(repositorySectionForPath(sections, "../shared/x.ts")?.path).toBe("x.ts");
    expect(repositorySectionForPath(sections, "README.md")).toBeNull();
    expect(repositorySectionForPath(sections, "apiary/x.ts")).toBeNull();
  });
});

describe("repositorySectionSummary", () => {
  const baseStatus: VcsStatusResult = {
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: false,
    refName: "feature/summary",
    hasWorkingTreeChanges: true,
    workingTree: {
      files: [{ path: "a.ts", insertions: 3, deletions: 1 }],
      insertions: 3,
      deletions: 1,
    },
    hasUpstream: true,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
  };

  it("uses workingTree.fileCount when files are omitted and falls back to files.length", () => {
    expect(repositorySectionSummary(baseStatus)).toEqual({
      branch: "feature/summary",
      isRepository: true,
      changedFiles: 1,
      pullRequest: null,
    });
    expect(
      repositorySectionSummary({
        ...baseStatus,
        workingTree: {
          files: [],
          filesOmitted: true,
          fileCount: 7,
          insertions: 12,
          deletions: 4,
        },
      }),
    ).toEqual({
      branch: "feature/summary",
      isRepository: true,
      changedFiles: 7,
      pullRequest: null,
    });
  });
});
