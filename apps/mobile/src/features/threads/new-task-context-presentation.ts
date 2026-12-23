import { refSearchMatches, sanitizeNewRefName } from "@t3tools/shared/git";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { changeRequestTermKind } from "../../lib/changeRequestTerm";
import type { ThreadEnvMode } from "@t3tools/contracts";
import { resolveSendEnvMode } from "@t3tools/shared/projectSettings";
import { mSource, msg, select, part } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";
import type { ComposerDraftWorkspaceSelection } from "../../state/use-composer-drafts";

type WorkspaceMode = "local" | "worktree";

export function resolveNewTaskWorkspaceSelection(input: {
  readonly selection: ComposerDraftWorkspaceSelection;
  readonly isGitRepo: boolean;
  /** A project folder that is no repository can still take a worktree of one it tracks. */
  readonly tracksGitRepositories?: boolean | undefined;
}): ComposerDraftWorkspaceSelection {
  const { selection } = input;
  if (input.isGitRepo) return selection;
  const mode = resolveSendEnvMode({
    requestedEnvMode: selection.mode,
    isGitRepo: false,
    tracksGitRepositories: input.tracksGitRepositories === true,
  });
  return {
    mode,
    ...(selection.autoWorktree && input.tracksGitRepositories === true
      ? { autoWorktree: true }
      : {}),
    branch: null,
    worktreePath: null,
    ...(selection.repositories !== undefined ? { repositories: selection.repositories } : {}),
  };
}

export function resolveNewTaskWorkspaceLabel(
  input: {
    readonly workspaceMode: WorkspaceMode;
    readonly autoWorktree: boolean;
    readonly worktreePath: string | null;
  },
  resolve: MessageResolver = mSource,
): string {
  if (input.autoWorktree) return resolve(msg("Auto"));
  if (input.workspaceMode === "worktree") {
    return resolve(msg("New worktree"));
  }
  return input.worktreePath ? resolve(msg("Current worktree")) : resolve(msg("Current checkout"));
}

export function resolveNewTaskBranchWorktreePath(input: {
  readonly workspaceMode: WorkspaceMode;
  readonly projectCwd: string;
  readonly branchWorktreePath: string | null | undefined;
}): string | null {
  if (
    input.workspaceMode === "worktree" ||
    !input.branchWorktreePath ||
    input.branchWorktreePath === input.projectCwd
  ) {
    return null;
  }
  return input.branchWorktreePath;
}

export function resolveNewTaskLocalWorkspaceSelection(input: {
  readonly branches: ReadonlyArray<{
    readonly name: string;
    readonly current: boolean;
    readonly worktreePath?: string | null;
  }>;
  readonly projectCwd: string;
}): {
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly awaitsCurrentBranch: boolean;
} {
  const currentBranch = input.branches.find((branch) => branch.current) ?? null;
  if (!currentBranch) {
    return {
      branch: null,
      worktreePath: null,
      awaitsCurrentBranch: true,
    };
  }

  return {
    branch: currentBranch.name,
    worktreePath: resolveNewTaskBranchWorktreePath({
      workspaceMode: "local",
      projectCwd: input.projectCwd,
      branchWorktreePath: currentBranch.worktreePath,
    }),
    awaitsCurrentBranch: false,
  };
}

export function resolveNewTaskBranchLabel(
  input: {
    readonly branchName: string | null;
    readonly startFromOrigin: boolean;
    readonly workspaceMode: WorkspaceMode;
    readonly pullRequestReference?: string;
  },
  resolve: MessageResolver = mSource,
): string {
  if (input.workspaceMode === "worktree" && input.pullRequestReference) {
    const parsed = sourceControlClients.parseChangeRequestUrl(input.pullRequestReference);
    if (parsed)
      return resolve(
        msg`${select(
          { term: changeRequestTermKind(parsed.definition.changeRequest) },
          {
            mr: part`From MR #${{ number: parsed.link.number }}`,
            cr: part`From change request #${{ number: parsed.link.number }}`,
            other: part`From PR #${{ number: parsed.link.number }}`,
          },
        )}`,
      );
  }
  if (!input.branchName) {
    return resolve(msg("Choose branch"));
  }

  if (input.workspaceMode === "local") {
    return input.branchName;
  }

  // Only the server can determine a local branch's configured remote.
  return input.startFromOrigin
    ? resolve(msg`From ${{ branchName: input.branchName }} (remote)`)
    : resolve(msg`From ${{ branchName: input.branchName }}`);
}

export function shouldCheckoutNewTaskBranch(input: {
  readonly branchIsCurrent: boolean;
  readonly branchWorktreePath: string | null | undefined;
  readonly workspaceMode: WorkspaceMode;
}): boolean {
  return input.workspaceMode === "local" && !input.branchIsCurrent && !input.branchWorktreePath;
}

export function filterNewTaskBranches<T extends { readonly name: string }>(
  branches: ReadonlyArray<T>,
  rawQuery: string,
): ReadonlyArray<T> {
  const query = sanitizeNewRefName(rawQuery);
  return query.length === 0
    ? branches
    : branches.filter((branch) => refSearchMatches(branch.name, query));
}

/**
 * A worktree with no chosen base starts from the default branch, and a local
 * selection the user just switched to follows the current checkout until refs
 * load. Both are derived, never written back, so a late ref list or t3.json
 * default still wins.
 */
export function fillNewTaskWorkspaceBranch(input: {
  readonly selection: ComposerDraftWorkspaceSelection;
  readonly branches: ReadonlyArray<{
    readonly name: string;
    readonly current: boolean;
    readonly isDefault: boolean;
    readonly isRemote?: boolean;
    readonly worktreePath?: string | null;
  }>;
  readonly projectCwd: string | null;
  readonly worktreeDefaultSettled: boolean;
}): ComposerDraftWorkspaceSelection {
  const { selection } = input;
  if (selection.branch !== null) return selection;
  if (selection.mode === "worktree") {
    // The default may only exist as origin/<default>, so search remote refs too.
    const base =
      input.branches.find((branch) => branch.isDefault) ??
      input.branches.find((branch) => !branch.isRemote && branch.current) ??
      null;
    return input.worktreeDefaultSettled && base
      ? { ...selection, branch: base.name, worktreePath: null }
      : selection;
  }
  if (!selection.followsCurrentCheckout || input.projectCwd === null) return selection;
  const local = resolveNewTaskLocalWorkspaceSelection({
    branches: input.branches.filter((branch) => !branch.isRemote),
    projectCwd: input.projectCwd,
  });
  return local.awaitsCurrentBranch
    ? selection
    : { ...selection, branch: local.branch, worktreePath: local.worktreePath };
}

/**
 * The workspace a new-task draft starts in: its own selection, else the
 * project's default mode, with the branch filled in as above. The new-task
 * flow, its send path and the home pending-drafts list all resolve through
 * this, so what each shows is what is sent.
 */
export function resolveNewTaskDraftWorkspace(input: {
  readonly selection: ComposerDraftWorkspaceSelection | undefined;
  readonly canChooseWorkspace: boolean;
  readonly defaultMode: ThreadEnvMode;
  readonly defaultModeSettled: boolean;
  /** The server and provider can start an Auto thread; without them Auto takes a new worktree. */
  readonly offersAuto: boolean;
  readonly isGitRepo: boolean;
  readonly tracksGitRepositories?: boolean | undefined;
  readonly branches: Parameters<typeof fillNewTaskWorkspaceBranch>[0]["branches"];
  readonly projectCwd: string | null;
}): ComposerDraftWorkspaceSelection {
  const selection = input.canChooseWorkspace ? input.selection : undefined;
  const chosen =
    selection ??
    ({
      ...(input.defaultMode === "auto"
        ? { mode: "local", autoWorktree: true }
        : { mode: input.defaultMode }),
      branch: null,
      worktreePath: null,
    } satisfies ComposerDraftWorkspaceSelection);
  const { autoWorktree, ...withoutAuto } = chosen;
  return fillNewTaskWorkspaceBranch({
    selection: resolveNewTaskWorkspaceSelection({
      selection:
        autoWorktree && !input.offersAuto
          ? { ...withoutAuto, mode: "worktree", branch: null, worktreePath: null }
          : chosen,
      isGitRepo: input.isGitRepo,
      tracksGitRepositories: input.tracksGitRepositories,
    }),
    branches: input.branches,
    projectCwd: input.projectCwd,
    worktreeDefaultSettled: selection?.mode !== undefined || input.defaultModeSettled,
  });
}
