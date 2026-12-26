import { GitRefName, NonBlankString } from "@t3tools/contracts/baseSchemas";
import {
  VcsCleanupWorktreeResult,
  type VcsListWorktreesInput,
  VcsListWorktreesResult,
  type VcsWorktreeEntry,
} from "@t3tools/contracts/git";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Argument from "effect/cli/Argument";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { projectLocationFlags } from "./config.ts";
import {
  jsonFlag,
  printJson,
  projectFlag,
  reportThreadErrors,
  resolveProject,
  type ThreadTools,
  ThreadUsageError,
  withThreadTools,
} from "./thread.ts";

const inventoryFlags = {
  ...projectLocationFlags,
  project: projectFlag,
  cwd: Flag.String("cwd").pipe(
    Flag.withSchema(NonBlankString),
    Flag.withDescription("Registered repository folder to inspect. Defaults to the project root."),
    Flag.optional,
  ),
  baseBranch: Flag.String("base-branch").pipe(
    Flag.withSchema(GitRefName),
    Flag.withDescription("Branch to check for merged work, for example origin/main."),
    Flag.optional,
  ),
  json: jsonFlag,
};

const inventory = Effect.fn("cli.worktree.inventory")(function* (
  tools: ThreadTools,
  flags: {
    readonly project: string;
    readonly cwd: Option.Option<string>;
    readonly baseBranch: Option.Option<string>;
  },
) {
  const project = yield* resolveProject(tools, flags.project);
  const path = yield* Path.Path;
  const input = {
    projectId: project.id,
    ...(Option.isSome(flags.cwd) ? { cwd: path.resolve(flags.cwd.value) } : {}),
    ...(Option.isSome(flags.baseBranch) ? { baseBranch: flags.baseBranch.value } : {}),
  } satisfies VcsListWorktreesInput;
  const result = yield* tools.call("t3_worktree_inventory", input, VcsListWorktreesResult);
  return { input, result };
});

function displayWorktree(entry: VcsWorktreeEntry) {
  return [
    entry.path,
    entry.branch ?? "(detached)",
    entry.head?.slice(0, 12) ?? "no commit",
    entry.upstream ? `tracks ${entry.upstream}` : "no upstream",
    entry.merged === null ? "merge unknown" : entry.merged ? "merged" : "unmerged",
    entry.dirty === null ? "changes unknown" : entry.dirty ? "dirty" : "clean",
    ...(entry.threadCount
      ? [`${entry.threadCount} linked ${entry.threadCount === 1 ? "thread" : "threads"}`]
      : []),
    ...(entry.blockedReason ? [`protected (${entry.blockedReason})`] : []),
  ].join("  ");
}

const list = Command.make("list", inventoryFlags).pipe(
  Command.withDescription("List Git worktrees with branch, upstream, merge and cleanup status."),
  Command.withHandler((flags) =>
    withThreadTools(
      { ...flags, readOnly: true, clientLabel: "t3 worktree list" },
      Effect.fn("cli.worktree.list")(function* (tools) {
        const { result } = yield* inventory(tools, flags);
        if (flags.json) return yield* printJson(result);
        yield* Console.log(
          `${result.cwd}  Checking merges into ${result.baseBranch ?? "(unknown branch)"}`,
        );
        for (const entry of result.worktrees) yield* Console.log(displayWorktree(entry));
      }),
    ).pipe(reportThreadErrors),
  ),
);

const remove = Command.make("remove", {
  ...inventoryFlags,
  path: Argument.String("path").pipe(
    Argument.withSchema(NonBlankString),
    Argument.withDescription("Checkout path from t3 worktree list."),
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDescription("Confirm removing this checkout from disk. The branch stays."),
    Flag.withDefault(false),
  ),
  allowUnmerged: Flag.Boolean("allow-unmerged").pipe(
    Flag.withDescription(
      "Also confirm removal if the branch is unmerged or its merge status is unknown.",
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Remove a clean, unused worktree after confirming with --yes. Keep its branch.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (!flags.yes) {
        return yield* new ThreadUsageError({
          detail: "Review t3 worktree list, then pass --yes to confirm removal of this checkout.",
        });
      }
      return yield* withThreadTools(
        { ...flags, clientLabel: "t3 worktree remove" },
        Effect.fn("cli.worktree.remove")(function* (tools) {
          const path = (yield* Path.Path).resolve(flags.path);
          const { input, result } = yield* inventory(tools, flags);
          const entry = result.worktrees.find((worktree) => worktree.path === path);
          if (!entry) {
            return yield* new ThreadUsageError({
              detail:
                "This path is not a registered checkout. Use the exact path from t3 worktree list.",
            });
          }
          if (entry.blockedReason || !entry.branch || !entry.head) {
            return yield* new ThreadUsageError({
              detail: `This checkout is protected (${entry.blockedReason ?? "missing branch or commit"}).`,
            });
          }
          if (entry.merged !== true && !flags.allowUnmerged) {
            return yield* new ThreadUsageError({
              detail:
                "This branch is not known to be merged. Pass --allow-unmerged as well to keep the branch and remove its checkout.",
            });
          }
          const removed = yield* tools.call(
            "t3_worktree_remove",
            {
              ...input,
              path: entry.path,
              expectedHead: entry.head,
              expectedBranch: entry.branch,
              confirm: true,
              ...(entry.merged !== true ? { allowUnmerged: true } : {}),
            },
            VcsCleanupWorktreeResult,
          );
          if (flags.json) return yield* printJson(removed);
          yield* Console.log(`Removed ${removed.path}. Kept branch ${removed.branch}.`);
        }),
      );
    }).pipe(reportThreadErrors),
  ),
);

export const worktreeCommand = Command.make("worktree").pipe(
  Command.withDescription(
    "List a project's Git worktrees or remove a checkout while keeping its branch.",
  ),
  Command.withSubcommands([list, remove]),
);
