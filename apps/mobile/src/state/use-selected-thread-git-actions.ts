import type { ThreadRepositorySelection } from "./use-thread-repository";
import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage, gitCommandErrorDetail } from "@t3tools/client-runtime/errors";

import {
  type EnvironmentProject,
  type EnvironmentThreadShell,
  threadRuntimeIsActive,
} from "@t3tools/client-runtime/state/shell";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  createVcsStatusRevalidationAtomFamily,
  type GitActionRequestInput,
  type RunVcsStackedActionInput,
  type VcsActionOperation,
  type VcsRef,
} from "@t3tools/client-runtime/state/vcs";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  EnvironmentAuthorizationError,
  type GitRunStackedActionResult,
} from "@t3tools/contracts";
import { sanitizeFeatureBranchName } from "@t3tools/shared/git";
import * as Cause from "effect/Cause";
import { getMessages, msg, useMessages, type M, mSource } from "gt-react-native";

import { AsyncResult } from "effect/reactivity";

import { useBranches } from "../state/queries";
import { serverEnvironment } from "./server";
import { vcsActionManager, vcsEnvironment } from "../state/vcs";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "./atom-registry";
import { readEnvironmentScope, useEnvironmentScope } from "./session";
import {
  environmentConnectedAtom,
  setPendingConnectionError,
} from "./use-remote-environment-registry";
import { useAtomCommand } from "./use-atom-command";
import type { GitRepositoryTarget } from "./thread-git-target";
import {
  noteRepositoryGitAction,
  showGitActionResult,
  type GitActionResultNotification,
} from "./use-vcs-action-state";
import { useThreadSelection } from "./use-thread-selection";
import { useSelectedThreadWorktree } from "./use-selected-thread-worktree";

function refreshFailureMessage(cause: Cause.Cause<unknown>, m: M): string {
  const error = Cause.squash(cause);
  return errorDisplayMessage(error, m) ?? m(msg("Failed to refresh git status."));
}

let statusRefreshErrorToken = 0;

function setStatusRefreshError(message: string | null): void {
  statusRefreshErrorToken += 1;
  setPendingConnectionError(message);
}

// Selecting a thread or reconnecting its environment refreshes the checkout's
// status once, shared by every sheet that shows it.
const selectedThreadStatusRevalidation = createVcsStatusRevalidationAtomFamily({
  refreshStatus: vcsEnvironment.refreshStatus,
  makeInput: (cwd) => ({ cwd, omitResult: true }),
  connected: environmentConnectedAtom,
  onRefreshed: (result) => {
    if (AsyncResult.isSuccess(result)) {
      setStatusRefreshError(null);
      return;
    }
    const token = ++statusRefreshErrorToken;
    void getMessages()
      .catch(() => mSource)
      .then((m) => {
        if (token !== statusRefreshErrorToken) return;
        setPendingConnectionError(refreshFailureMessage(result.cause, m));
      });
  },
});

export function useSelectedThreadGitActions(
  target?: ThreadRepositorySelection | GitRepositoryTarget,
) {
  const m = useMessages();
  const repository = typeof target === "object" && "cwd" in target ? target : undefined;
  const resourceId = typeof target === "object" && "cwd" in target ? undefined : target;
  const bindWorkspaceCheckout = useAtomCommand(serverEnvironment.workspaceCheckout, {
    reportFailure: false,
  });
  const readRefs = useAtomCommand(vcsEnvironment.readRefs, { reportFailure: false });
  const refreshStatus = useAtomCommand(vcsEnvironment.refreshStatus, { reportFailure: false });
  const switchRef = useAtomCommand(vcsEnvironment.switchRef, { reportFailure: false });
  const createRef = useAtomCommand(vcsEnvironment.createRef, { reportFailure: false });
  const createWorktree = useAtomCommand(vcsEnvironment.createWorktree, { reportFailure: false });
  const pull = useAtomCommand(vcsEnvironment.pull, { reportFailure: false });
  const { selectedThread, selectedThreadProject } = useThreadSelection();
  const threadRef = selectedThread
    ? { environmentId: selectedThread.environmentId, threadId: selectedThread.id }
    : null;
  const reportGitActionResult = (result: GitActionResultNotification) => {
    if (threadRef !== null) showGitActionResult({ ...result, threadRef });
  };
  const hasSourceControlScope = useEnvironmentScope(
    selectedThread?.environmentId ?? null,
    AuthSourceControlWriteScope,
  );
  const canOperateThread = useEnvironmentScope(
    selectedThread?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const canBindWorkspaceCheckout = useAtomValue(
    serverEnvironment.workspaceCheckout.permissionAtom(selectedThread?.environmentId ?? null),
  );
  const threadWorktree = useSelectedThreadWorktree(resourceId);
  const selectedThreadCwd = repository?.cwd ?? threadWorktree.selectedThreadCwd;
  const repositoryTarget = repository === undefined ? threadWorktree.repositoryTarget : undefined;
  const canWriteSourceControl = hasSourceControlScope && selectedThreadCwd !== null;
  const followsThreadBranch = repository === undefined;
  const checkoutBusy =
    threadRuntimeIsActive(selectedThread?.runtime) ||
    selectedThread?.source.pendingRuntimeRequest != null;
  const canChangeThreadBranch =
    followsThreadBranch &&
    canWriteSourceControl &&
    canOperateThread &&
    canBindWorkspaceCheckout &&
    !checkoutBusy;
  const canCreateFeatureBranch = followsThreadBranch
    ? canChangeThreadBranch
    : canWriteSourceControl;
  const runStackedAction = useAtomCommand(
    vcsActionManager.runStackedAction({
      environmentId: selectedThread?.environmentId ?? null,
      cwd: selectedThreadCwd,
      ...(repositoryTarget === undefined ? {} : { repositoryTarget }),
    }),
    { reportFailure: false },
  );

  const selectedThreadGitRootCwd = selectedThreadCwd;
  const branchTarget = {
    environmentId: selectedThread?.environmentId ?? null,
    cwd: selectedThreadGitRootCwd,
    query: null,
  };
  const branchState = useBranches(branchTarget);
  const bindThreadCheckout = async (thread: NonNullable<typeof selectedThread>, cwd: string) => {
    if (!readEnvironmentScope(thread.environmentId, AuthOrchestrationOperateScope)) {
      return AsyncResult.failure<never, EnvironmentAuthorizationError>(
        Cause.fail(
          new EnvironmentAuthorizationError({
            requiredScope: AuthOrchestrationOperateScope,
            message: m(msg("This connection cannot update the thread's branch.")),
          }),
        ),
      );
    }
    return bindWorkspaceCheckout({
      environmentId: thread.environmentId,
      input: {
        threadId: thread.id,
        cwd,
        expectedWorktreePath: thread.worktreePath,
        expectedWorkspaceRevisionId: repositoryTarget?.workspaceRevisionId ?? null,
        ...(repositoryTarget === undefined ? {} : { resourceId: repositoryTarget.resourceId }),
      },
    });
  };

  const refreshSelectedThreadGitStatus = async (options?: {
    readonly quiet?: boolean;
    readonly cwd?: string | null;
  }) => {
    if (!selectedThread || !selectedThreadProject) {
      return null;
    }

    const cwd = options?.cwd ?? selectedThreadCwd;
    if (!cwd) {
      return null;
    }

    const target = { environmentId: selectedThread.environmentId, cwd };
    const execute = () =>
      refreshStatus({
        environmentId: selectedThread.environmentId,
        input: { cwd, omitResult: true },
      });
    const result = options?.quiet
      ? await execute()
      : await vcsActionManager.track(
          appAtomRegistry,
          target,
          {
            operation: "refresh_status",
            label: m(msg("Refreshing source control status")),
          },
          execute,
        );
    if (AsyncResult.isFailure(result)) {
      setStatusRefreshError(refreshFailureMessage(result.cause, m));
      return null;
    }
    setStatusRefreshError(null);
    return result.value;
  };

  useAtomMount(
    selectedThreadStatusRevalidation(
      selectedThread && selectedThreadProject && selectedThreadCwd
        ? { environmentId: selectedThread.environmentId, cwd: selectedThreadCwd }
        : null,
    ),
  );

  const runSelectedThreadGitMutation = async <T, E>(
    operation: VcsActionOperation,
    label: string,
    execute: (input: {
      readonly thread: EnvironmentThreadShell;
      readonly project: EnvironmentProject;
      readonly cwd: string;
    }) => Promise<AtomCommandResult<T, E>>,
    options?: { readonly managedExternally?: boolean; readonly changesThreadBranch?: boolean },
  ): Promise<T | null> => {
    if (
      !selectedThread ||
      !selectedThreadProject ||
      !selectedThreadCwd ||
      !readEnvironmentScope(selectedThread.environmentId, AuthSourceControlWriteScope) ||
      (options?.changesThreadBranch === true &&
        followsThreadBranch &&
        (checkoutBusy ||
          !canBindWorkspaceCheckout ||
          !readEnvironmentScope(selectedThread.environmentId, AuthOrchestrationOperateScope)))
    ) {
      return null;
    }

    const target = {
      environmentId: selectedThread.environmentId,
      cwd: selectedThreadCwd,
    };
    setStatusRefreshError(null);
    if (repository !== undefined) {
      noteRepositoryGitAction({
        threadRef: { environmentId: selectedThread.environmentId, threadId: selectedThread.id },
        cwd: selectedThreadCwd,
      });
    }
    const run = () =>
      execute({
        thread: selectedThread,
        project: selectedThreadProject,
        cwd: selectedThreadCwd,
      });
    const result =
      options?.managedExternally === true
        ? await run()
        : await vcsActionManager.track(appAtomRegistry, target, { operation, label }, run);
    if (AsyncResult.isFailure(result)) {
      const error = Cause.squash(result.cause);
      const message =
        gitCommandErrorDetail(error) ??
        errorDisplayMessage(error, m) ??
        m(msg("Git action failed."));
      setStatusRefreshError(message);
      reportGitActionResult({
        type: "error",
        title: m(msg("Git action failed")),
        description: message,
      });
      return null;
    }
    return result.value;
  };

  const refreshSelectedThreadBranches = async (): Promise<ReadonlyArray<VcsRef> | null> => {
    const { environmentId, cwd } = branchTarget;
    if (environmentId === null || cwd === null) return null;
    // Auto feature branch names must avoid every local ref, not just the first page.
    const refs: VcsRef[] = [];
    let cursor: number | null = 0;
    while (cursor !== null) {
      const page = await readRefs({
        environmentId,
        input: { cwd, refKind: "local", limit: 100, cursor, refresh: cursor === 0 },
      });
      if (AsyncResult.isFailure(page)) {
        const error = Cause.squash(page.cause);
        const message = errorDisplayMessage(error, m) ?? m(msg("Failed to refresh branches."));
        setStatusRefreshError(message);
        reportGitActionResult({
          type: "error",
          title: m(msg("Git action failed")),
          description: message,
        });
        return null;
      }
      refs.push(...page.value.refs);
      cursor = page.value.nextCursor;
    }
    setStatusRefreshError(null);
    return refs;
  };

  const syncSelectedThreadBranchState = async (input: {
    readonly thread: EnvironmentThreadShell;
    readonly cwd: string;
  }): Promise<AtomCommandResult<void, unknown>> => {
    // Git already changed; refresh even if binding fails so the sheet shows the current branch.
    const updateResult = followsThreadBranch
      ? await bindThreadCheckout(input.thread, input.cwd)
      : AsyncResult.success(undefined);
    branchState.refresh();
    await refreshSelectedThreadGitStatus({ quiet: true, cwd: input.cwd });
    return AsyncResult.isFailure(updateResult)
      ? AsyncResult.failure(updateResult.cause)
      : AsyncResult.success(undefined);
  };

  const onCheckoutSelectedThreadBranch = async (branch: string, worktreePath?: string | null) => {
    return runSelectedThreadGitMutation(
      "switch_ref",
      m(msg("Switching branch")),
      async ({ thread, cwd }) => {
        const result = worktreePath
          ? AsyncResult.success({ refName: branch })
          : await switchRef({
              environmentId: thread.environmentId,
              input: {
                cwd,
                ...(repositoryTarget === undefined ? {} : { repositoryTarget }),
                refName: branch,
              },
            });
        if (AsyncResult.isFailure(result)) {
          return result;
        }
        const syncResult = await syncSelectedThreadBranchState({
          thread,
          cwd: worktreePath ?? cwd,
        });
        return AsyncResult.isFailure(syncResult) ? AsyncResult.failure(syncResult.cause) : result;
      },
      { changesThreadBranch: true },
    );
  };

  const onCreateSelectedThreadBranch = async (branch: string) => {
    return runSelectedThreadGitMutation(
      "create_ref",
      m(msg("Creating branch")),
      async ({ thread, cwd }) => {
        const result = await createRef({
          environmentId: thread.environmentId,
          input: {
            cwd,
            ...(repositoryTarget === undefined ? {} : { repositoryTarget }),
            refName: branch,
            switchRef: true,
          },
        });
        if (AsyncResult.isFailure(result)) {
          return result;
        }
        const syncResult = await syncSelectedThreadBranchState({
          thread,
          cwd,
        });
        return AsyncResult.isFailure(syncResult) ? AsyncResult.failure(syncResult.cause) : result;
      },
      { changesThreadBranch: true },
    );
  };

  const onCreateSelectedThreadWorktree = async (nextWorktree: {
    readonly baseBranch: string;
    readonly newBranch: string;
  }) => {
    // A worktree moves the thread, which a repository beside it never does.
    if (!followsThreadBranch) return null;
    return runSelectedThreadGitMutation(
      "create_worktree",
      m(msg("Creating worktree")),
      async ({ thread, project, cwd }) => {
        const result = await createWorktree({
          environmentId: thread.environmentId,
          input: {
            cwd: repositoryTarget === undefined ? project.workspaceRoot : cwd,
            ...(repositoryTarget === undefined ? {} : { repositoryTarget }),
            refName: nextWorktree.baseBranch,
            newRefName: sanitizeFeatureBranchName(nextWorktree.newBranch),
            path: null,
          },
        });
        if (AsyncResult.isFailure(result)) {
          return result;
        }
        const syncResult = await syncSelectedThreadBranchState({
          thread,
          cwd: result.value.worktree.path,
        });
        return AsyncResult.isFailure(syncResult) ? AsyncResult.failure(syncResult.cause) : result;
      },
      { changesThreadBranch: true },
    );
  };

  const onPullSelectedThreadBranch = async () => {
    await runSelectedThreadGitMutation(
      "pull",
      m(msg("Pulling latest changes")),
      async ({ thread, cwd }) => {
        const result = await pull({
          environmentId: thread.environmentId,
          input: { cwd, ...(repositoryTarget === undefined ? {} : { repositoryTarget }) },
        });
        if (AsyncResult.isFailure(result)) {
          return result;
        }
        await refreshSelectedThreadGitStatus({ quiet: true, cwd });
        reportGitActionResult({
          type: "success",
          title:
            result.value.status === "skipped_up_to_date"
              ? m(msg("Already up to date"))
              : m(msg`Pulled latest on ${{ branch: result.value.refName }}`),
        });
        return result;
      },
    );
  };

  const onRunSelectedThreadGitAction = async (
    input: GitActionRequestInput & Pick<RunVcsStackedActionInput, "onProgress">,
  ): Promise<GitRunStackedActionResult | null> => {
    const actionId = uuidv4();
    return await runSelectedThreadGitMutation(
      "run_change_request",
      m(msg("Running source control action")),
      async ({ thread, cwd }) => {
        const result = await runStackedAction({
          actionId,
          action: input.action,
          ...(input.commitMessage ? { commitMessage: input.commitMessage } : {}),
          ...(input.featureBranch ? { featureBranch: input.featureBranch } : {}),
          ...(input.expectedBranch !== undefined ? { expectedBranch: input.expectedBranch } : {}),
          ...(input.filePaths?.length ? { filePaths: [...input.filePaths] } : {}),
          threadId: thread.id,
          ...(input.onProgress ? { onProgress: input.onProgress } : {}),
        });
        if (AsyncResult.isFailure(result)) {
          return result;
        }

        if (result.value.branch.status === "created" && result.value.branch.name) {
          const syncResult = await syncSelectedThreadBranchState({
            thread,
            cwd,
          });
          if (AsyncResult.isFailure(syncResult)) {
            return AsyncResult.failure(syncResult.cause);
          }
        } else {
          await refreshSelectedThreadGitStatus({ quiet: true, cwd });
        }
        reportGitActionResult({
          type: "success",
          title: result.value.toast.title,
          description: result.value.toast.description,
          prUrl: result.value.toast.cta.kind === "open_pr" ? result.value.toast.cta.url : undefined,
        });
        return result;
      },
      { managedExternally: true, changesThreadBranch: input.featureBranch === true },
    );
  };

  return {
    canWriteSourceControl,
    canChangeThreadBranch,
    canCreateFeatureBranch,
    refreshSelectedThreadGitStatus,
    refreshSelectedThreadBranches,
    onCheckoutSelectedThreadBranch,
    onCreateSelectedThreadBranch,
    onCreateSelectedThreadWorktree,
    onPullSelectedThreadBranch,
    onRunSelectedThreadGitAction,
  };
}
