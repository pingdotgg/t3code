import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import { assertCheckoutIdle, busyThreadsInCheckout } from "./sharedCheckoutGuard.ts";

const projectId = ProjectId.make("project-a");
const otherProjectId = ProjectId.make("project-b");
const nestedProjectId = ProjectId.make("project-nested");
const childRepositoryProjectId = ProjectId.make("project-child-repository");
const trackedProjectId = ProjectId.make("project-tracked");
const trackedNestedProjectId = ProjectId.make("project-tracked-nested");
const missingTrackedProjectId = ProjectId.make("project-tracked-missing");

const thread = (
  title: string,
  overrides: {
    readonly projectId?: ProjectId;
    readonly worktreePath?: string | null;
    readonly activityRunStatus?: "preparing" | "starting" | "running" | "waiting" | null;
    readonly archived?: boolean;
  } = {},
) => ({
  archived: overrides.archived ?? false,
  id: ThreadId.make(title),
  title,
  projectId: overrides.projectId ?? projectId,
  worktreePath: overrides.worktreePath ?? null,
  activityRunStatus:
    overrides.activityRunStatus === undefined ? "running" : overrides.activityRunStatus,
});

describe("busyThreadsInCheckout", () => {
  it("finds running local threads in the project root checkout", () => {
    const busy = busyThreadsInCheckout({
      checkoutPaths: ["/repo"],
      projectIds: new Set([projectId]),
      threads: [
        thread("local running"),
        thread("local idle", { activityRunStatus: null }),
        thread("worktree running", { worktreePath: "/worktrees/a" }),
        thread("other project", { projectId: otherProjectId }),
      ],
    });

    expect(busy.map(({ title }) => title)).toEqual(["local running"]);
  });

  it("finds running threads that share a worktree", () => {
    const busy = busyThreadsInCheckout({
      checkoutPaths: ["/worktrees/a"],
      projectIds: new Set(),
      threads: [
        thread("same worktree", { worktreePath: "/worktrees/a", activityRunStatus: "waiting" }),
        thread("other worktree", { worktreePath: "/worktrees/b" }),
        thread("local running"),
      ],
    });

    expect(busy.map(({ title }) => title)).toEqual(["same worktree"]);
  });
});

describe("assertCheckoutIdle", () => {
  const guardLayer = (input: {
    readonly repositoryRoot: string | ((cwd: string) => string | null);
    readonly threads: ReadonlyArray<ReturnType<typeof thread>>;
    readonly projects?: ReadonlyArray<{
      readonly id: ProjectId;
      readonly workspaceRoot: string;
      readonly trackedFolders?: ReadonlyArray<{
        readonly path: string;
        readonly name: string;
      }>;
    }>;
    readonly failWorktreeLookup?: boolean;
    readonly taskFolder?: { readonly root: string; readonly projectPath: string };
  }) =>
    Layer.mergeAll(
      NodeServices.layer,
      Layer.mock(GitWorkflowService.GitWorkflowService)({
        repositoryRoot: (cwd) =>
          Effect.succeed(
            typeof input.repositoryRoot === "function"
              ? input.repositoryRoot(cwd)
              : cwd === "/repo/missing"
                ? null
                : cwd.startsWith("/repo/child")
                  ? "/repo/child"
                  : input.repositoryRoot,
          ),
      }),
      Layer.mock(ProjectService.ProjectService)({
        snapshot: Effect.succeed({
          projects: input.projects ?? [
            { id: projectId, workspaceRoot: "/repo" },
            { id: nestedProjectId, workspaceRoot: "/repo/packages/app" },
            { id: childRepositoryProjectId, workspaceRoot: "/repo/child" },
            {
              id: trackedProjectId,
              workspaceRoot: "/workspace",
              trackedFolders: [{ path: "/repo", name: "repo" }],
            },
            {
              id: trackedNestedProjectId,
              workspaceRoot: "/workspace-nested",
              trackedFolders: [{ path: "/repo/packages/lib", name: "lib" }],
            },
            {
              id: missingTrackedProjectId,
              workspaceRoot: "/workspace-missing",
              trackedFolders: [{ path: "/repo/missing", name: "missing" }],
            },
            { id: otherProjectId, workspaceRoot: "/other" },
          ],
        } as never),
      }),
      Layer.mock(TaskFolders.TaskFolders)({
        find: (target) =>
          Effect.succeed(
            (input.taskFolder && target.startsWith(input.taskFolder.root)
              ? input.taskFolder
              : null) as never,
          ),
      }),
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getShellSnapshot: (options) =>
          options?.worktreePath !== undefined && input.failWorktreeLookup
            ? Effect.fail("worktree lookup failed" as never)
            : Effect.succeed(
                (() => {
                  const matching = input.threads.filter(
                    (candidate) =>
                      (options?.projectId === undefined ||
                        candidate.projectId === options.projectId) &&
                      (options?.worktreePath === undefined ||
                        candidate.worktreePath === options.worktreePath),
                  );
                  return {
                    threads: matching.filter((candidate) => !candidate.archived),
                    archivedThreads: matching.filter((candidate) => candidate.archived),
                  } as never;
                })(),
              ),
      }),
    );

  it.effect("refuses a switch from a subdirectory of a busy checkout", () =>
    Effect.gen(function* () {
      const error = yield* assertCheckoutIdle("test", "/repo/src").pipe(
        Effect.flip,
        Effect.provide(guardLayer({ repositoryRoot: "/repo", threads: [thread("local running")] })),
      );
      expect(error.detail).toContain("'local running'");
    }),
  );

  it.effect("keeps a busy thread when another lookup fails", () =>
    Effect.gen(function* () {
      const error = yield* assertCheckoutIdle("test", "/repo").pipe(
        Effect.flip,
        Effect.provide(
          guardLayer({
            repositoryRoot: "/repo",
            threads: [thread("local running")],
            failWorktreeLookup: true,
          }),
        ),
      );
      expect(error.detail).toContain("'local running'");
    }),
  );

  it.effect(
    "refuses a switch in a repository of a running multi-repository thread's task folder",
    () =>
      Effect.gen(function* () {
        const error = yield* assertCheckoutIdle("test", "/tasks/a/shop/api").pipe(
          Effect.flip,
          Effect.provide(
            guardLayer({
              repositoryRoot: "/tasks/a/shop/api",
              projects: [
                {
                  id: projectId,
                  workspaceRoot: "/shop",
                  trackedFolders: [{ path: "/shop/api", name: "api" }],
                },
              ],
              threads: [thread("working on api", { worktreePath: "/tasks/a/shop" })],
              taskFolder: { root: "/tasks/a", projectPath: "/tasks/a/shop" },
            }),
          ),
        );
        expect(error.detail).toContain("'working on api'");
      }),
  );

  it.effect("refuses a switch while a nested project or archived thread is working", () =>
    Effect.gen(function* () {
      const error = yield* assertCheckoutIdle("test", "/repo").pipe(
        Effect.flip,
        Effect.provide(
          guardLayer({
            repositoryRoot: "/repo",
            threads: [
              thread("nested running", { projectId: nestedProjectId }),
              thread("archived running", { archived: true }),
              thread("other running", { projectId: otherProjectId }),
              thread("child repository running", { projectId: childRepositoryProjectId }),
            ],
          }),
        ),
      );
      // Exactly these two: a third busy thread would read "and 1 more".
      expect(error.detail).toMatch(
        /^'(nested|archived) running' and '(nested|archived) running' are still working/,
      );
    }),
  );

  it.effect("refuses a switch while a local thread shares the checkout via a tracked folder", () =>
    Effect.gen(function* () {
      const error = yield* assertCheckoutIdle("test", "/repo/src").pipe(
        Effect.flip,
        Effect.provide(
          guardLayer({
            repositoryRoot: "/repo",
            threads: [
              thread("tracked running", { projectId: trackedProjectId }),
              thread("tracked nested running", { projectId: trackedNestedProjectId }),
              thread("tracked worktree running", {
                projectId: trackedProjectId,
                worktreePath: "/worktrees/a",
              }),
              thread("tracked missing running", { projectId: missingTrackedProjectId }),
            ],
          }),
        ),
      );
      // Exactly these two: a third busy thread would read "and 1 more".
      expect(error.detail).toMatch(
        /^('tracked running' and 'tracked nested running'|'tracked nested running' and 'tracked running') are still working/,
      );
    }),
  );

  it.effect("matches Windows nested tracked folders without false prefix matches", () =>
    Effect.gen(function* () {
      const error = yield* assertCheckoutIdle("test", "C:\\repo\\src").pipe(
        Effect.flip,
        Effect.provide(
          guardLayer({
            repositoryRoot: (cwd) =>
              cwd.toLowerCase().startsWith("c:\\repo\\") ? "C:\\repo" : null,
            projects: [
              {
                id: trackedProjectId,
                workspaceRoot: "C:\\workspace",
                trackedFolders: [{ path: "C:\\repo", name: "repo" }],
              },
              {
                id: trackedNestedProjectId,
                workspaceRoot: "C:\\workspace-nested",
                trackedFolders: [{ path: "C:\\repo\\packages\\lib", name: "lib" }],
              },
              {
                id: otherProjectId,
                workspaceRoot: "C:\\workspace-other",
                trackedFolders: [{ path: "C:\\repo-other", name: "repo-other" }],
              },
            ],
            threads: [
              thread("win tracked running", { projectId: trackedProjectId }),
              thread("win nested running", { projectId: trackedNestedProjectId }),
              thread("win prefix other running", { projectId: otherProjectId }),
            ],
          }),
        ),
      );
      expect(error.detail).toMatch(
        /^('win tracked running' and 'win nested running'|'win nested running' and 'win tracked running') are still working/,
      );
    }),
  );

  it.effect("refuses a switch in a freshly discovered child repo before snapshot sync", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempRoot = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-shared-guard-test-",
      });
      const workspace = path.join(tempRoot, "workspace");
      const otherWorkspace = path.join(tempRoot, "other-workspace");
      const newRepo = path.join(workspace, "new-repo");
      const newRepoSrc = path.join(newRepo, "src");
      const ignoredRepo = path.join(workspace, "ignored-repo");
      for (const dir of [
        otherWorkspace,
        newRepoSrc,
        path.join(newRepo, ".git"),
        path.join(ignoredRepo, ".git"),
      ]) {
        yield* fileSystem.makeDirectory(dir, { recursive: true });
      }
      yield* fileSystem.writeFileString(
        path.join(workspace, "t3.json"),
        JSON.stringify({ ignoreRepositories: ["ignored-repo"] }),
      );

      const projects = [
        { id: trackedProjectId, workspaceRoot: workspace, trackedFolders: [] },
        { id: otherProjectId, workspaceRoot: otherWorkspace, trackedFolders: [] },
      ];
      const threads = [
        thread("workspace local running", { projectId: trackedProjectId }),
        thread("sibling local running", { projectId: otherProjectId }),
      ];

      const error = yield* assertCheckoutIdle("test", newRepoSrc).pipe(
        Effect.flip,
        Effect.provide(
          guardLayer({
            repositoryRoot: newRepo,
            projects,
            threads,
          }),
        ),
      );
      expect(error.detail).toMatch(/^'workspace local running' is still working/);

      yield* assertCheckoutIdle("test", ignoredRepo).pipe(
        Effect.provide(
          guardLayer({
            repositoryRoot: ignoredRepo,
            projects,
            threads,
          }),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect.each(["direct", "symlink"])(
    "refuses a switch when a running project tracks the checkout via %s path",
    (spelling) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const repo = path.join(root, "api");
        const alias = path.join(root, "link");
        const workspaceRoot = path.join(root, "app");
        yield* fs.makeDirectory(workspaceRoot);
        yield* fs.makeDirectory(path.join(repo, ".git"), { recursive: true });
        yield* fs.symlink(repo, alias);
        const trackedFolders = [{ path: spelling === "direct" ? repo : alias, name: "api" }];
        const refusal = yield* assertCheckoutIdle("GitWorkflowService.switchRef", repo).pipe(
          Effect.match({ onFailure: (error) => error.detail, onSuccess: () => "allowed" }),
          Effect.provide(
            guardLayer({
              repositoryRoot: repo,
              projects: [
                { id: projectId, workspaceRoot, trackedFolders },
                { id: otherProjectId, workspaceRoot: repo },
              ],
              threads: [thread("editing api")],
            }),
          ),
        );
        expect(refusal).toContain("'editing api' is still working");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses a switch while a thread works in a subfolder or symlink of the checkout", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-shared-guard-sub-" });
      const repo = path.join(root, "repo");
      const repoSub = path.join(repo, "apps", "web");
      const nestedRepo = path.join(repo, "child");
      const otherRepo = path.join(root, "other");
      const aliasSub = path.join(root, "alias-sub");
      for (const dir of [repoSub, path.join(nestedRepo, ".git"), path.join(otherRepo, ".git")]) {
        yield* fs.makeDirectory(dir, { recursive: true });
      }
      yield* fs.symlink(repoSub, aliasSub);

      const check = (worktreePath: string) =>
        assertCheckoutIdle("GitWorkflowService.switchRef", repo).pipe(
          Effect.match({ onFailure: (error) => error.detail, onSuccess: () => "allowed" }),
          Effect.provide(
            guardLayer({
              repositoryRoot: (cwd) =>
                cwd === nestedRepo || cwd === otherRepo
                  ? cwd
                  : cwd === repo || cwd === repoSub
                    ? repo
                    : null,
              threads: [thread("running", { worktreePath })],
            }),
          ),
        );

      expect(yield* check(repoSub)).toContain("'running' is still working");
      expect(yield* check(aliasSub)).toContain("'running' is still working");
      expect(yield* check(nestedRepo)).toBe("allowed");
      expect(yield* check(otherRepo)).toBe("allowed");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("allows a switch when no thread is working", () =>
    assertCheckoutIdle("test", "/repo").pipe(
      Effect.provide(
        guardLayer({
          repositoryRoot: "/repo",
          threads: [
            thread("local idle", { activityRunStatus: null }),
            thread("tracked worktree running", {
              projectId: trackedProjectId,
              worktreePath: "/worktrees/a",
            }),
            thread("tracked missing running", { projectId: missingTrackedProjectId }),
          ],
        }),
      ),
    ),
  );
});
