import { branchNameFromTitle, formatGeneratedBranchName } from "@t3tools/shared/git";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  CommandId,
  type ChatAttachment,
  type OrchestrationMessageContext,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as GitWorkflow from "../git/GitWorkflowService.ts";
import type * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import type * as TextGeneration from "../textGeneration/TextGeneration.ts";
import type * as TaskFolders from "../workspace/TaskFolders.ts";
import type * as ThreadManagement from "./ThreadManagementService.ts";

// The agent waits for its branch name; a rate-limited provider would hold it for minutes.
const BRANCH_NAME_TIMEOUT = "20 seconds";

export const generateWorktreeBranchName = Effect.fn("branchRename.generateWorktreeBranchName")(
  function* (input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly cwd: string;
    readonly message: string;
    readonly attachments: ReadonlyArray<ChatAttachment>;
    readonly context?: OrchestrationMessageContext | undefined;
    readonly threads: ThreadManagement.ThreadManagementService["Service"];
    readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
    readonly textGeneration: TextGeneration.TextGeneration["Service"];
    readonly providerRegistry?: ProviderRegistry.ProviderRegistry["Service"] | undefined;
  }) {
    const settings = resolveProjectSettings(
      yield* input.serverSettings.getSettings,
      input.projectId,
    ).settings;
    // The agent waits for this name, so a title that somebody chose for the work gives it
    // without a model. One that only repeats the start of the prompt was not chosen.
    if (settings.branchNamingMode === "static") {
      const { thread } = yield* input.threads.getThreadRecords(input.threadId, []);
      const name =
        (thread.titleRenamed === true || thread.lineage.relationshipToParent === "subagent") &&
        !input.message.trimStart().startsWith(thread.title.replace(/\.{3}$/, ""))
          ? branchNameFromTitle(thread.title)
          : null;
      if (name !== null) {
        return {
          branch: formatGeneratedBranchName(name, {
            mode: "static",
            prefix: settings.branchNamePrefix,
            instructions: "",
          }),
          exactName: false,
        };
      }
    }
    const providers =
      input.providerRegistry === undefined ? [] : yield* input.providerRegistry.getProviders;
    const modelSelection =
      settings.sourceControlWriterModelSelection === null
        ? settings.textGenerationModelSelection
        : ServerSettings.selectSourceControlWriterModelSelection(
            settings,
            providers,
            input.projectId,
          );
    const current = yield* input.threads.getThreadShell(input.threadId);
    const sessionModelSelection = current
      ? {
          instanceId: current.modelSelection.instanceId,
          model: current.modelSelection.model,
        }
      : undefined;
    const result = yield* input.textGeneration.generateBranchName({
      naming: {
        mode: settings.branchNamingMode,
        prefix: settings.branchNamePrefix,
        instructions: settings.branchNameInstructions,
      },
      cwd: input.cwd,
      message: input.message,
      attachments: input.attachments,
      ...(input.context === undefined ? {} : { context: input.context }),
      projectId: input.projectId,
      modelSelection,
      ...(sessionModelSelection === undefined ? {} : { sessionModelSelection }),
      responseTimeout: BRANCH_NAME_TIMEOUT,
    });
    return {
      branch: result.branch,
      exactName: settings.branchNamingMode === "custom",
    };
  },
);

export const renameWorktreeBranchForThreads = Effect.fn(
  "branchRename.renameWorktreeBranchForThreads",
)(function* (input: {
  readonly commandIdPrefix: string;
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly cwd: string;
  readonly oldBranch: string;
  readonly worktreePath: string | null;
  readonly name: { readonly branch: string; readonly exactName: boolean };
  readonly onRenamed?: ((branch: string) => void) | undefined;
  readonly taskFolderRoot?: string | undefined;
  readonly threads: ThreadManagement.ThreadManagementService["Service"];
  readonly git: GitWorkflow.GitWorkflowService["Service"];
  readonly taskFolders?: TaskFolders.TaskFolders["Service"] | undefined;
}) {
  const current = yield* input.threads.getThreadShell(input.threadId);
  if (
    !current ||
    current.deletedAt !== null ||
    (input.taskFolderRoot === undefined &&
      (yield* input.git.currentBranch(input.cwd)) !== input.oldBranch)
  ) {
    return null;
  }
  const renamed = yield* Effect.gen(function* () {
    if (input.taskFolderRoot === undefined || input.taskFolders === undefined) {
      return yield* input.git.renameBranch({
        cwd: input.cwd,
        oldBranch: input.oldBranch,
        newBranch: input.name.branch,
        exactName: input.name.exactName,
      });
    }
    return yield* input.taskFolders.renameBranch({
      root: input.taskFolderRoot,
      oldBranch: input.oldBranch,
      newBranch: input.name.branch,
      exactName: input.name.exactName,
    });
  }).pipe(
    Effect.tap((result) => Effect.sync(() => input.onRenamed?.(result.branch))),
    Effect.uninterruptible,
  );
  const owner = yield* input.threads.getThreadShell(input.threadId);
  if (owner?.worktreePath === input.worktreePath && owner.branch === input.oldBranch) {
    yield* input.threads.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(input.commandIdPrefix),
      threadId: input.threadId,
      branch: renamed.branch,
      expectedBranch: input.oldBranch,
      expectedWorktreePath: input.worktreePath,
    });
  }
  const visited = new Set([input.threadId]);
  // Reread after each pass so descendants that inherit their parent's branch are included.
  while (true) {
    const snapshot = yield* input.threads.getShellSnapshot(
      input.worktreePath === null
        ? { projectId: input.projectId }
        : { worktreePath: input.worktreePath },
    );
    const sharing = [...snapshot.threads, ...snapshot.archivedThreads].filter(
      (thread) =>
        !visited.has(thread.id) &&
        (input.worktreePath !== null || thread.projectId === input.projectId) &&
        thread.worktreePath === input.worktreePath &&
        thread.branch === input.oldBranch,
    );
    if (sharing.length === 0) break;
    for (const thread of sharing) {
      visited.add(thread.id);
      yield* input.threads.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make(`${input.commandIdPrefix}:${thread.id}`),
        threadId: thread.id,
        branch: renamed.branch,
        expectedBranch: input.oldBranch,
        expectedWorktreePath: input.worktreePath,
      });
    }
  }
  yield* input.git.invalidateLocalStatus(input.cwd);
  return renamed.branch;
});
