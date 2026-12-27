import type { GitHistoryMutationAction } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as GitHistory from "./GitHistory.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import { assertCheckoutIdle } from "./sharedCheckoutGuard.ts";

function modifiesCheckedOutFiles(action: GitHistoryMutationAction): boolean {
  switch (action.kind) {
    case "checkout":
    case "merge":
    case "rebase":
    case "pull":
    case "cherryPick":
    case "revert":
    case "reset":
    case "rollback":
    case "stashSave":
    case "stashAction":
    case "conflictResolve":
      return true;
    case "createBranch":
      return action.checkout !== false;
    case "createTag":
    case "push":
    case "renameBranch":
    case "deleteRef":
    case "commit":
      return false;
  }
}

function affectsBranchOrHead(action: GitHistoryMutationAction): boolean {
  switch (action.kind) {
    case "checkout":
    case "createBranch":
    case "renameBranch":
    case "deleteRef":
    case "merge":
    case "rebase":
    case "pull":
    case "cherryPick":
    case "revert":
    case "reset":
    case "commit":
    case "conflictResolve":
      return true;
    case "createTag":
    case "push":
    case "rollback":
    case "stashSave":
    case "stashAction":
      return false;
  }
}

export const handlers = Effect.gen(function* () {
  const history = yield* GitHistory.GitHistory;
  const broadcasterOpt = yield* Effect.serviceOption(VcsStatusBroadcaster.VcsStatusBroadcaster);
  const gitWorkflowOpt = yield* Effect.serviceOption(GitWorkflowService.GitWorkflowService);
  const projectServiceOpt = yield* Effect.serviceOption(ProjectService.ProjectService);
  const threadManagementOpt = yield* Effect.serviceOption(
    ThreadManagementService.ThreadManagementService,
  );
  const taskFoldersOpt = yield* Effect.serviceOption(TaskFolders.TaskFolders);
  const fsOpt = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOpt = yield* Effect.serviceOption(Path.Path);

  const refreshStatus = (cwd: string, switchedHead: boolean) =>
    Option.isNone(broadcasterOpt)
      ? Effect.void
      : (switchedHead
          ? broadcasterOpt.value.refreshAfterCheckout(cwd)
          : broadcasterOpt.value.refreshLocalStatus(cwd)
        ).pipe(Effect.ignoreCause({ log: true }), Effect.forkDetach, Effect.asVoid);

  return {
    "git.history.repository": history.repository,
    "git.history.log": history.log,
    "git.history.detail": history.detail,
    "git.history.diff": history.diff,
    "git.history.fileContents": history.fileContents,
    "git.history.workingTree": history.workingTree,
    "git.history.stashFiles": history.stashFiles,
    "git.history.fetch": (input: Parameters<typeof history.fetch>[0]) =>
      history.fetch(input).pipe(Effect.tap(() => refreshStatus(input.cwd, false))),
    "git.history.mutate": Effect.fn("git.history.mutate")(function* (
      input: Parameters<typeof history.mutate>[0],
    ) {
      const canGuard =
        modifiesCheckedOutFiles(input.action) &&
        Option.isSome(gitWorkflowOpt) &&
        Option.isSome(projectServiceOpt) &&
        Option.isSome(threadManagementOpt) &&
        Option.isSome(taskFoldersOpt) &&
        Option.isSome(fsOpt) &&
        Option.isSome(pathOpt);
      const guardBeforeExecute = canGuard
        ? (root: string) =>
            assertCheckoutIdle("GitHistory.mutate", root).pipe(
              Effect.provideService(GitWorkflowService.GitWorkflowService, gitWorkflowOpt.value),
              Effect.provideService(ProjectService.ProjectService, projectServiceOpt.value),
              Effect.provideService(
                ThreadManagementService.ThreadManagementService,
                threadManagementOpt.value,
              ),
              Effect.provideService(TaskFolders.TaskFolders, taskFoldersOpt.value),
              Effect.provideService(FileSystem.FileSystem, fsOpt.value),
              Effect.provideService(Path.Path, pathOpt.value),
              Effect.as(null),
              Effect.catchTags({
                GitCommandError: (err) => Effect.succeed(err.detail),
              }),
            )
        : undefined;
      return yield* history
        .mutate(input, guardBeforeExecute)
        .pipe(Effect.tap(() => refreshStatus(input.cwd, affectsBranchOrHead(input.action))));
    }),
    "git.history.generateCommitMessage": history.generateCommitMessage,
  };
});
