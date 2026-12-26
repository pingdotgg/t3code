import {
  GitCommandError,
  type VcsCleanupWorktreeInput,
  type VcsCleanupWorktreeResult,
  type VcsListWorktreesInput,
  type VcsListWorktreesResult,
  type VcsWorktreeEntry,
} from "@t3tools/contracts/git";
import { isNetworkPath, isSameOrInsideProjectPath } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";

export class WorktreeManagement extends Context.Service<
  WorktreeManagement,
  {
    readonly listWorktrees: (
      input: VcsListWorktreesInput,
    ) => Effect.Effect<VcsListWorktreesResult, GitCommandError>;
    readonly cleanupWorktree: (
      input: VcsCleanupWorktreeInput,
      beforeRemove?: Effect.Effect<void, GitCommandError>,
    ) => Effect.Effect<VcsCleanupWorktreeResult, GitCommandError>;
  }
>()("t3/vcs/WorktreeManagement") {}

function failure(cwd: string, detail: string) {
  return new GitCommandError({
    operation: "WorktreeManagement",
    command: "git worktree",
    cwd,
    detail,
  });
}

const make = Effect.gen(function* () {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const threads = yield* ProjectionStore.ProjectionStoreV2;
  const folders = yield* TaskFolders.TaskFolders;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const repository = Effect.fnUntraced(function* (input: VcsListWorktreesInput) {
    const shells = yield* projects
      .listShells()
      .pipe(
        Effect.mapError(() => failure(input.cwd ?? "", "Could not read the registered projects.")),
      );
    const project = shells.find((entry) => entry.id === input.projectId);
    const cwd = input.cwd ?? project?.workspaceRoot;
    if (
      !project ||
      !cwd ||
      (cwd !== project.workspaceRoot &&
        !project.trackedFolders?.some((folder) => folder.path === cwd))
    ) {
      return yield* failure(
        cwd ?? "",
        "Choose a registered project or one of its tracked folders.",
      );
    }
    return { cwd, shells };
  });

  const branches = Effect.fnUntraced(function* (cwd: string, requested: string | undefined) {
    const read = (args: readonly string[]) =>
      git.execute({
        cwd,
        operation: "WorktreeManagement.branches",
        args: ["for-each-ref", ...args],
        timeoutMs: 15_000,
        maxOutputBytes: 16 * 1024 * 1024,
      });
    const refs = yield* read([
      "--format=%(refname)%00%(objectname)%00%(upstream:short)%00%(symref)",
      "refs/heads",
      "refs/remotes",
    ]);
    const names = new Map<string, { head: string; upstream: string | null }>();
    let remoteHead: string | undefined;
    for (const line of refs.stdout.split("\n")) {
      const [name, head, upstream, symref] = line.split("\0");
      if (!name || !head) continue;
      if (name === "refs/remotes/origin/HEAD" && symref) remoteHead = symref;
      names.set(name, { head, upstream: upstream || null });
    }
    // Only a branch Git just listed may be the base. Never interpret client input as a revision expression.
    const candidates = requested
      ? [`refs/heads/${requested}`, `refs/remotes/${requested}`, requested]
      : [
          remoteHead,
          "refs/remotes/origin/main",
          "refs/heads/main",
          "refs/remotes/origin/master",
          "refs/heads/master",
        ];
    const base = candidates.find((name) => name && names.has(name));
    if (requested && !base)
      return yield* failure(cwd, "The base branch no longer exists. Refresh worktrees.");
    const merged = new Map<string, string>();
    if (base) {
      const result = yield* read([
        `--merged=${names.get(base)!.head}`,
        "--format=%(refname)%00%(objectname)",
        "refs/heads",
      ]);
      for (const line of result.stdout.split("\n")) {
        const [name, head] = line.split("\0");
        if (name && head) merged.set(name, head);
      }
    }
    const shortName = base?.replace(/^refs\/(heads|remotes)\//, "");
    const baseBranch =
      base && shortName && names.has("refs/heads/" + shortName) && base.startsWith("refs/remotes/")
        ? base
        : (shortName ?? null);
    return { baseBranch, names, merged };
  });

  const dirty = (cwd: string) =>
    git
      .execute({
        operation: "WorktreeManagement.status",
        cwd,
        args: [
          "--no-optional-locks",
          "status",
          "--porcelain=v1",
          "-z",
          "--untracked-files=normal",
          "--ignore-submodules=none",
        ],
        maxOutputBytes: 4096,
        appendTruncationMarker: true,
        stopAtOutputLimit: true,
        timeoutMs: 15_000,
      })
      .pipe(
        Effect.map((result) => result.stdoutTruncated || result.stdout !== ""),
        Effect.orElseSucceed(() => null),
      );

  const physical = (value: string) =>
    isNetworkPath(value)
      ? Effect.succeed(value)
      : fs.realPath(value).pipe(Effect.orElseSucceed(() => value));

  const inspect = Effect.fnUntraced(function* (input: VcsListWorktreesInput, target?: string) {
    const { cwd, shells } = yield* repository(input);
    const [entries, refs, bindings] = yield* Effect.all(
      [
        git.inspectWorktrees(cwd, target ? (value) => value === target : undefined),
        branches(cwd, input.baseBranch),
        threads
          .getThreadWorktreePaths({ includeArchived: true })
          .pipe(
            Effect.mapError(() =>
              failure(cwd, "Could not verify which threads use these worktrees."),
            ),
          ),
      ],
      { concurrency: 3 },
    );
    const projectPaths = shells.flatMap((project) => [
      project.workspaceRoot,
      ...(project.trackedFolders ?? []).map((folder) => folder.path),
    ]);
    const paths = new Set([...projectPaths, ...bindings.map((binding) => binding.worktreePath)]);
    const resolved = new Map(
      yield* Effect.forEach(
        paths,
        (value) => physical(value).pipe(Effect.map((real) => [value, real] as const)),
        { concurrency: 8 },
      ),
    );
    const worktrees = yield* Effect.forEach(
      entries,
      (entry) =>
        Effect.gen(function* () {
          const { worktree, head, main, branch, locked, prunable, valid } = entry;
          const root = yield* physical(worktree);
          const inside = (value: string) =>
            isSameOrInsideProjectPath(worktree, value) ||
            isSameOrInsideProjectPath(root, resolved.get(value) ?? value);
          const threadCount = bindings.filter((binding) => inside(binding.worktreePath)).length;
          const ref = "refs/heads/" + branch;
          const local = branch ? refs.names.get(ref) : undefined;
          const merged =
            refs.baseBranch && head && local?.head === head ? refs.merged.get(ref) === head : null;
          const changed = valid ? yield* dirty(worktree) : null;
          const task =
            valid && !main
              ? yield* folders.find(worktree).pipe(Effect.mapError((e) => failure(cwd, e.detail)))
              : null;
          const blockedReason = main
            ? "main"
            : locked
              ? "locked"
              : !valid || prunable
                ? "missing"
                : projectPaths.some(inside)
                  ? "project"
                  : threadCount
                    ? "active"
                    : task
                      ? "taskFolder"
                      : !branch
                        ? "detached"
                        : changed
                          ? "dirty"
                          : changed === null || !head || local?.head !== head
                            ? "unknown"
                            : null;
          return {
            path: worktree,
            branch,
            head,
            main,
            locked,
            prunable,
            upstream: local?.upstream ?? null,
            merged,
            dirty: changed,
            threadCount,
            blockedReason,
          } satisfies VcsWorktreeEntry;
        }),
      { concurrency: 4 },
    );
    return { cwd, baseBranch: refs.baseBranch, worktrees };
  });

  const listWorktrees: WorktreeManagement["Service"]["listWorktrees"] = Effect.fn(
    "WorktreeManagement.listWorktrees",
  )(function* (input) {
    return yield* inspect(input);
  });

  const cleanupWorktree: WorktreeManagement["Service"]["cleanupWorktree"] = Effect.fn(
    "WorktreeManagement.cleanupWorktree",
  )(function* (input, beforeRemove) {
    const { cwd } = yield* repository(input);
    const target = input.path;
    if (
      !path.isAbsolute(target) ||
      !(yield* git.listWorktreePaths(cwd, (value) => value === target)).includes(target)
    ) {
      return yield* failure(cwd, "The checkout is no longer registered with this repository.");
    }
    yield* folders
      .removeWorktree({
        cwd,
        path: target,
        force: false,
        projectCommands: "request-not-permitted",
        beforeRemoveCheckout: Effect.gen(function* () {
          const {
            worktrees: [current],
          } = yield* inspect(input, target);
          if (
            !current ||
            current.head !== input.expectedHead ||
            current.branch !== input.expectedBranch
          ) {
            return yield* failure(
              cwd,
              "The checkout has changed. Refresh worktrees before removing it.",
            );
          }
          if (current.blockedReason)
            return yield* failure(cwd, `This worktree is protected (${current.blockedReason}).`);
          if (current.merged !== true && !input.allowUnmerged) {
            return yield* failure(
              cwd,
              "The branch is not known to be merged. Confirm removal of the unmerged checkout.",
            );
          }
          if (beforeRemove) yield* beforeRemove;
        }),
      })
      .pipe(Effect.mapError((e) => (e._tag === "TaskFolderError" ? failure(cwd, e.detail) : e)));
    return { path: target, branch: input.expectedBranch };
  });
  return WorktreeManagement.of({ listWorktrees, cleanupWorktree });
});

export const layer = Layer.effect(WorktreeManagement, make);
