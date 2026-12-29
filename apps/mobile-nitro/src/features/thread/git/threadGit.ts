import { useAtomMount, useAtomValue } from "@effect/atom-react";
import { resolveChangeRequestLinkTarget } from "@t3tools/client-runtime/change-request-links";
import { isStandaloneIssueLink, resolveIssueLinkTarget } from "@t3tools/client-runtime/issue-links";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  type AtomCommandResult,
  executeAtomQuery,
  isAtomCommandInterrupted,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import {
  changeRequestTerminologyFor,
  createVcsStatusRevalidationAtomFamily,
  type DefaultBranchConfirmableAction,
  type GitActionRequestInput,
  requiresDefaultBranchConfirmation,
  type RunVcsStackedActionInput,
  type VcsActionOperation,
  vcsActionLabelText,
} from "@t3tools/client-runtime/state/vcs";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
} from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  GitRunStackedActionResult,
  VcsListRefsInput,
  VcsRef,
  VcsStatusResult,
} from "@t3tools/contracts/git";
import { resolveAutoFeatureBranchName, sanitizeNewRefName } from "@t3tools/shared/git";
import * as Atom from "effect/reactivity/Atom";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg, select } from "gt-i18n";
import type { StackNavigationProp } from "nitro-ui-navigation";

import { m, useMessages } from "../../../i18n/messages.ts";
import { openUrl, randomUUID } from "../../../platform/native.ts";
import type { DetailRoutes } from "../../../routes.ts";
import { commandError, formatQueryError, pullRequests } from "../../../state/forge.ts";
import { useOptionalAtomValue } from "../../../state/optionalAtom.ts";
import { appAtomRegistry } from "../../../state/registry.ts";
import {
  serverEnvironment,
  readEnvironmentScope,
  useEnvironmentScope,
} from "../../../state/server.ts";
import { issueTrackerEnvironment } from "../../../state/sourceControl.ts";
import { workspaceConnections } from "../../../state/threadList.ts";
import {
  environmentProjects,
  environmentThreadDetails,
  environmentThreadShells,
  projectAtomOrNone,
  threadEnvironment,
} from "../../../state/threads.ts";
import { vcsActionManager, vcsEnvironment } from "../../../state/vcs.ts";
import { hideToast, showAlert, showToast } from "../../../ui/uikit.ts";

type Navigation = StackNavigationProp<DetailRoutes>;

/** The thread's checkout: its worktree, else its project folder. */
export interface ThreadGitTarget extends ScopedThreadRef {
  readonly cwd: string;
  readonly workspaceRoot: string;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly projectId: string;
}

const connectedAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    get(workspaceConnections.environmentsAtom).some(
      (environment) =>
        environment.environmentId === environmentId && environment.connectionState === "connected",
    ),
  ).pipe(Atom.withLabel(`nitro:thread-git:connected:${environmentId}`)),
);

// Opening a thread or reconnecting its environment refreshes the checkout's status once.
const statusRevalidation = createVcsStatusRevalidationAtomFamily({
  refreshStatus: vcsEnvironment.refreshStatus,
  makeInput: (cwd) => ({ cwd, omitResult: true }),
  connected: connectedAtom,
});

/** apps/mobile's selected-thread git state: the checkout, its live status and running action. */
export function useThreadGit(threadRef: ScopedThreadRef) {
  const m = useMessages();
  const shell = useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef));
  const detailWorktreePath = useAtomValue(environmentThreadDetails.worktreePathAtom(threadRef));
  const project = useAtomValue(projectAtomOrNone(threadRef.environmentId, shell?.projectId));
  const worktreePath = detailWorktreePath ?? shell?.worktreePath ?? null;
  const workspaceRoot = project?.workspaceRoot || null;
  const cwd = worktreePath ?? workspaceRoot;
  const target: ThreadGitTarget | null =
    cwd === null || workspaceRoot === null || shell === null
      ? null
      : {
          ...threadRef,
          cwd,
          workspaceRoot,
          worktreePath,
          branch: shell.branch,
          projectId: shell.projectId,
        };
  const statusAtom =
    cwd === null
      ? null
      : vcsEnvironment.status({ environmentId: threadRef.environmentId, input: { cwd } });
  const statusResult = useOptionalAtomValue(statusAtom);
  const refreshStatusQuery = () => {
    if (statusAtom !== null) appAtomRegistry.refresh(statusAtom);
  };
  const status = statusResult === null ? null : AsyncResult.getOrElse(statusResult, () => null);
  const statusError =
    statusResult !== null && statusResult._tag === "Failure"
      ? formatQueryError(statusResult.cause)
      : null;
  useAtomMount(
    statusRevalidation(cwd === null ? null : { environmentId: threadRef.environmentId, cwd }),
  );
  const actionState = useAtomValue(
    vcsActionManager.stateAtom({ environmentId: threadRef.environmentId, cwd }),
  );
  const canWrite = useEnvironmentScope(threadRef.environmentId, AuthSourceControlWriteScope);
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  return {
    target,
    shell,
    status,
    statusError,
    refreshStatusQuery,
    operationLabel: vcsActionLabelText(actionState, m),
    canWrite,
    canChangeBranch: canWrite && canOperate,
  };
}

const RESULT_DISMISS_MS = 5_000;
let toastTimer: ReturnType<typeof setTimeout> | undefined;

/** apps/mobile's git result toast: five seconds, with View when the action left a PR. */
function showResult(title: string, description?: string, prUrl?: string, onOpen?: () => void) {
  clearTimeout(toastTimer);
  showToast({
    message: description ? `${title}\n${description}` : title,
    actionTitle: prUrl ? m(msg({ context: "verb, opens the pull request" })`View`) : "",
    onAction: () => onOpen?.(),
    onDismiss: () => clearTimeout(toastTimer),
  });
  toastTimer = setTimeout(hideToast, RESULT_DISMISS_MS);
}

function showFailure(message: string) {
  void showAlert(m(msg("Git action failed")), message);
}

function failureMessage(result: AtomCommandResult<unknown, unknown>, fallback: string): string {
  return commandError(result) ?? fallback;
}

async function refreshStatus(
  target: ThreadGitTarget,
  options?: { readonly quiet?: boolean; readonly cwd?: string },
): Promise<boolean> {
  const cwd = options?.cwd ?? target.cwd;
  const execute = () =>
    runAtomCommand(
      appAtomRegistry,
      vcsEnvironment.refreshStatus,
      { environmentId: target.environmentId, input: { cwd, omitResult: true } },
      { reportFailure: false },
    );
  const result = options?.quiet
    ? await execute()
    : await vcsActionManager.track(
        appAtomRegistry,
        { environmentId: target.environmentId, cwd },
        { operation: "refresh_status", label: m(msg("Refreshing source control status")) },
        execute,
      );
  if (AsyncResult.isFailure(result)) {
    if (!options?.quiet)
      void showAlert(
        m(msg("Couldn't refresh")),
        failureMessage(result, m(msg("Failed to refresh git status."))),
      );
    return false;
  }
  return true;
}

export function refreshThreadGitStatus(target: ThreadGitTarget): Promise<boolean> {
  return refreshStatus(target);
}

async function mutate<T>(
  target: ThreadGitTarget,
  operation: VcsActionOperation,
  label: string,
  execute: () => Promise<AtomCommandResult<T, unknown>>,
  options?: { readonly managedExternally?: boolean; readonly changesThreadBranch?: boolean },
): Promise<T | null> {
  if (
    !readEnvironmentScope(target.environmentId, AuthSourceControlWriteScope) ||
    (options?.changesThreadBranch === true &&
      !readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope))
  ) {
    return null;
  }
  const result =
    options?.managedExternally === true
      ? await execute()
      : await vcsActionManager.track(
          appAtomRegistry,
          { environmentId: target.environmentId, cwd: target.cwd },
          { operation, label },
          execute,
        );
  if (AsyncResult.isFailure(result)) {
    showFailure(failureMessage(result, m(msg("Git action failed."))));
    return null;
  }
  return result.value;
}

/** Git already changed; the thread records its new branch, and the status refreshes regardless. */
async function syncThreadBranch(
  target: ThreadGitTarget,
  cwd: string,
  next: {
    readonly branch: string | null;
    readonly worktreePath?: string | null;
    readonly expectedBranch?: string | null;
  },
): Promise<AtomCommandResult<void, unknown>> {
  const update = readEnvironmentScope(target.environmentId, AuthOrchestrationOperateScope)
    ? await runAtomCommand(
        appAtomRegistry,
        threadEnvironment.updateMetadata,
        {
          environmentId: target.environmentId,
          input: { threadId: target.threadId, ...next },
        },
        { reportFailure: false },
      )
    : null;
  await refreshStatus(target, { quiet: true, cwd });
  return update !== null && AsyncResult.isFailure(update)
    ? AsyncResult.failure(update.cause)
    : AsyncResult.success(undefined);
}

export function checkoutThreadBranch(target: ThreadGitTarget, branch: string) {
  return mutate(
    target,
    "switch_ref",
    m(msg("Switching branch")),
    async () => {
      const result = await runAtomCommand(
        appAtomRegistry,
        vcsEnvironment.switchRef,
        { environmentId: target.environmentId, input: { cwd: target.cwd, refName: branch } },
        { reportFailure: false },
      );
      if (AsyncResult.isFailure(result)) return result;
      const sync = await syncThreadBranch(target, target.cwd, {
        branch: result.value.refName ?? target.branch,
        worktreePath: target.worktreePath,
      });
      return AsyncResult.isFailure(sync) ? AsyncResult.failure(sync.cause) : result;
    },
    { changesThreadBranch: true },
  );
}

export function createThreadBranch(target: ThreadGitTarget, branch: string) {
  return mutate(
    target,
    "create_ref",
    m(msg("Creating branch")),
    async () => {
      const result = await runAtomCommand(
        appAtomRegistry,
        vcsEnvironment.createRef,
        {
          environmentId: target.environmentId,
          input: { cwd: target.cwd, refName: branch, switchRef: true },
        },
        { reportFailure: false },
      );
      if (AsyncResult.isFailure(result)) return result;
      const sync = await syncThreadBranch(target, target.cwd, {
        branch: result.value.refName ?? target.branch,
        worktreePath: target.worktreePath,
      });
      return AsyncResult.isFailure(sync) ? AsyncResult.failure(sync.cause) : result;
    },
    { changesThreadBranch: true },
  );
}

export function createThreadWorktree(
  target: ThreadGitTarget,
  input: { readonly baseBranch: string; readonly newBranch: string },
) {
  return mutate(
    target,
    "create_worktree",
    m(msg("Creating worktree")),
    async () => {
      const result = await runAtomCommand(
        appAtomRegistry,
        vcsEnvironment.createWorktree,
        {
          environmentId: target.environmentId,
          input: {
            cwd: target.workspaceRoot,
            refName: input.baseBranch,
            newRefName: sanitizeNewRefName(input.newBranch),
            path: null,
          },
        },
        { reportFailure: false },
      );
      if (AsyncResult.isFailure(result)) return result;
      const sync = await syncThreadBranch(target, result.value.worktree.path, {
        branch: result.value.worktree.refName,
        worktreePath: result.value.worktree.path,
      });
      return AsyncResult.isFailure(sync) ? AsyncResult.failure(sync.cause) : result;
    },
    { changesThreadBranch: true },
  );
}

export async function pullThreadBranch(target: ThreadGitTarget): Promise<void> {
  await mutate(target, "pull", m(msg("Pulling latest changes")), async () => {
    const result = await runAtomCommand(
      appAtomRegistry,
      vcsEnvironment.pull,
      { environmentId: target.environmentId, input: { cwd: target.cwd } },
      { reportFailure: false },
    );
    if (AsyncResult.isFailure(result)) return result;
    await refreshStatus(target, { quiet: true });
    showResult(
      result.value.status === "skipped_up_to_date"
        ? m(msg("Already up to date"))
        : m(msg`Pulled latest on ${{ branch: result.value.refName }}`),
    );
    return result;
  });
}

export function runThreadGitAction(
  target: ThreadGitTarget,
  input: GitActionRequestInput & Pick<RunVcsStackedActionInput, "onProgress">,
  navigation: Navigation,
): Promise<GitRunStackedActionResult | null> {
  return mutate(
    target,
    "run_change_request",
    m(msg("Running source control action")),
    async () => {
      const result = await runAtomCommand(
        appAtomRegistry,
        vcsActionManager.runStackedAction({
          environmentId: target.environmentId,
          cwd: target.cwd,
        }),
        {
          actionId: randomUUID(),
          action: input.action,
          ...(input.commitMessage ? { commitMessage: input.commitMessage } : {}),
          ...(input.featureBranch ? { featureBranch: input.featureBranch } : {}),
          ...(input.expectedBranch !== undefined ? { expectedBranch: input.expectedBranch } : {}),
          ...(input.filePaths?.length ? { filePaths: [...input.filePaths] } : {}),
          threadId: target.threadId,
          ...(input.onProgress ? { onProgress: input.onProgress } : {}),
        },
        { reportFailure: false },
      );
      if (AsyncResult.isFailure(result)) return result;
      if (result.value.branch.status === "created" && result.value.branch.name) {
        // The commit stands even when the server refuses this because the thread already moved on.
        await syncThreadBranch(target, target.cwd, {
          branch: result.value.branch.name,
          expectedBranch: target.branch,
        });
      } else {
        await refreshStatus(target, { quiet: true });
      }
      const { toast } = result.value;
      const prUrl = toast.cta.kind === "open_pr" ? toast.cta.url : undefined;
      showResult(toast.title, toast.description, prUrl, () => {
        if (prUrl) void openThreadPullRequest(navigation, target, prUrl);
      });
      return result;
    },
    { managedExternally: true, changesThreadBranch: input.featureBranch === true },
  );
}

/** The local branches, read fresh for decisions such as naming a feature branch. */
async function readLocalBranches(target: ThreadGitTarget): Promise<ReadonlyArray<VcsRef> | null> {
  // Auto feature branch names must avoid every local ref, not just the first page.
  const refs: VcsRef[] = [];
  let cursor: number | null = 0;
  while (cursor !== null) {
    const input: VcsListRefsInput = {
      cwd: target.workspaceRoot,
      refKind: "local",
      limit: 100,
      cursor,
      refresh: cursor === 0,
    };
    const page = await runAtomCommand(
      appAtomRegistry,
      vcsEnvironment.readRefs,
      { environmentId: target.environmentId, input },
      { reportFailure: false },
    );
    if (AsyncResult.isFailure(page)) {
      showFailure(failureMessage(page, m(msg("Failed to refresh branches."))));
      return null;
    }
    for (const branch of page.value.refs) {
      if (!branch.isRemote) refs.push(branch);
    }
    const nextCursor: number | null = page.value.nextCursor;
    cursor = nextCursor !== null && nextCursor > cursor ? nextCursor : null;
  }
  return refs;
}

/** Pops back to the thread, so it shows the action's progress. */
export function returnToThread(navigation: Navigation, target: ScopedThreadRef) {
  const state = navigation.getState();
  const index = state.routes.findLastIndex(
    (route) =>
      route.name === "Thread" &&
      (route.params as DetailRoutes["Thread"] | undefined)?.threadId === target.threadId,
  );
  const count = state.index - index;
  if (index >= 0 && count > 0) navigation.pop(count);
}

export type TermKind = "pr" | "mr" | "cr";

export function termKind(status: VcsStatusResult | null): TermKind {
  const { singular } = changeRequestTerminologyFor(status);
  return singular === "merge request" ? "mr" : singular === "change request" ? "cr" : "pr";
}

let latestLinkPress = 0;

async function openThreadIssue(
  navigation: Navigation,
  target: Pick<ThreadGitTarget, "environmentId" | "projectId">,
  url: string,
  press: number,
): Promise<void> {
  const { environmentId } = target;
  const isLatest = () => press === latestLinkPress;
  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  if (config?.environment.capabilities.issues !== true) return openUrl(url);
  const query = <A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) =>
    executeAtomQuery(appAtomRegistry, atom, { reportFailure: false, reportDefect: false });
  try {
    // Only a standalone tracker's link needs the bindings, whose read probes the tracker.
    const connections = isStandaloneIssueLink(url)
      ? await query(issueTrackerEnvironment.connections({ environmentId, input: {} }))
      : null;
    if (!isLatest()) return;
    const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
    const issue = resolveIssueLinkTarget({
      url,
      projects: projects.filter((project) => project.environmentId === environmentId),
      preferredProjectId: target.projectId,
      trackers: connections?._tag === "Success" ? connections.value : undefined,
    });
    if (issue === null) return openUrl(url);
    const { projectId, tracker, scope, key } = issue.ref;
    const host = issue.ref.host === undefined ? {} : { host: issue.ref.host };
    const number = Number(key);
    const candidateUrl = sourceControlClients.changeRequestUrlFromReferenceAutolink(url);
    if (candidateUrl !== null && Number.isInteger(number) && number > 0) {
      const candidate = { projectId, ...host, repository: scope, number };
      const preview = await query(pullRequests.preview({ environmentId, input: candidate }));
      if (!isLatest()) return;
      if (preview._tag === "Success") {
        return navigation.push("PullRequest", {
          environmentId,
          ...candidate,
          title: preview.value.title || `#${number}`,
        });
      }
      // A dropped connection says nothing about what the link names; the browser knows.
      if (isAtomCommandInterrupted(preview)) return openUrl(url);
    }
    navigation.push("Issue", {
      environmentId,
      projectId,
      tracker,
      ...host,
      scope,
      issueKey: key,
      title: /^\d+$/u.test(key) ? `#${key}` : key,
      url,
    });
  } catch {
    if (isLatest()) openUrl(url);
  }
}

/** Opens a change request or issue in its native screen when a project here reads it, else in Safari. */
export function openThreadPullRequest(
  navigation: Navigation,
  target: Pick<ThreadGitTarget, "environmentId" | "projectId">,
  url: string,
) {
  const press = ++latestLinkPress;
  const projects = appAtomRegistry.get(environmentProjects.projectsAtom);
  const link = resolveChangeRequestLinkTarget({
    url,
    projects,
    configLoaded: (environmentId) =>
      appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)) !== null,
    environmentId: target.environmentId,
    projectId: target.projectId as never,
    lendHostProject: true,
  });
  if (link === null) return openThreadIssue(navigation, target, url, press);
  navigation.push("PullRequest", {
    environmentId: target.environmentId,
    projectId: link.project.id,
    repository: link.repository,
    number: link.number,
    title: `#${link.number}`,
    ...(link.host === undefined ? {} : { host: link.host }),
  });
}

export function openExistingPullRequest(
  navigation: Navigation,
  target: Pick<ThreadGitTarget, "environmentId" | "projectId">,
  status: VcsStatusResult | null,
) {
  const term = termKind(status);
  const url = status?.pr?.state === "open" ? status.pr.url : null;
  if (url === null) {
    void showAlert(
      m(
        msg`${select({ term }, { mr: "No open MR", cr: "No open change request", other: "No open PR" })}`,
      ),
      m(
        msg`${select({ term }, { mr: "This branch does not have an open merge request.", cr: "This branch does not have an open change request.", other: "This branch does not have an open pull request." })}`,
      ),
    );
    return;
  }
  openThreadPullRequest(navigation, target, url);
}

function confirmableAction(action: GitActionRequestInput["action"]) {
  return action === "push" ||
    action === "create_pr" ||
    action === "commit_push" ||
    action === "commit_push_pr"
    ? action
    : null;
}

/**
 * Runs `input`, first asking on the default branch (GitConfirm): continue there, or move the
 * work to a new feature branch.
 */
export async function runThreadGitActionWithPrompt(
  navigation: Navigation,
  git: {
    readonly target: ThreadGitTarget;
    readonly status: VcsStatusResult | null;
    readonly canWrite: boolean;
    readonly canChangeBranch: boolean;
  },
  input: GitActionRequestInput,
): Promise<void> {
  if (!git.canWrite) return;
  const action = confirmableAction(input.action);
  const branchName = git.status?.refName;
  if (
    branchName &&
    action !== null &&
    !input.featureBranch &&
    requiresDefaultBranchConfirmation(input.action, git.status?.isDefaultRef ?? false)
  ) {
    navigation.push("GitConfirm", {
      environmentId: git.target.environmentId,
      threadId: git.target.threadId,
      confirmAction: action,
    });
    return;
  }
  returnToThread(navigation, git.target);
  await runThreadGitAction(git.target, input, navigation);
}

/**
 * GitConfirm's choices: run `action` on the default branch, or first move the work to a new
 * feature branch (a commit makes its own; otherwise one is created and checked out).
 */
export async function continueDefaultBranchAction(
  navigation: Navigation,
  git: Parameters<typeof runThreadGitActionWithPrompt>[1],
  action: DefaultBranchConfirmableAction,
  featureBranch: boolean,
  expectedBranch?: string,
) {
  if (featureBranch ? !git.canChangeBranch : !git.canWrite) return;
  returnToThread(navigation, git.target);
  if (!featureBranch) {
    await runThreadGitAction(
      git.target,
      { action, ...(expectedBranch !== undefined ? { expectedBranch } : {}) },
      navigation,
    );
    return;
  }
  if (action === "commit_push" || action === "commit_push_pr") {
    await runThreadGitAction(git.target, { action, featureBranch: true }, navigation);
    return;
  }
  const branches = await readLocalBranches(git.target);
  if (branches === null) return;
  const created = await createThreadBranch(
    git.target,
    resolveAutoFeatureBranchName(branches.map((branch) => branch.name)),
  );
  if (created === null) return;
  await runThreadGitAction(git.target, { action }, navigation);
}
