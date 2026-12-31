import { useAtomValue } from "@effect/atom-react";
import { compactBranchLabel } from "@t3tools/client-runtime/checkout-branch";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  requiresDefaultBranchConfirmation,
  resolveQuickAction,
  vcsActionLabelText,
} from "@t3tools/client-runtime/state/vcs";
import { AuthSourceControlWriteScope } from "@t3tools/contracts/auth";
import type { VcsStatusResult } from "@t3tools/contracts/git";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import type { StackNavigationProp } from "nitro-ui-navigation";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { randomUUID } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { commandError } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { vcsActionManager, vcsEnvironment } from "../../state/vcs.ts";
import type { HeaderMenu } from "../../ui/NavigationBar.tsx";
import { alert, showToast } from "../../ui/uikit.ts";
import { openExistingPullRequest } from "../thread/git/threadGit.ts";
import {
  clearRetainedCommitDraft,
  retainedCommitDraftKey,
  retainedDraftsAtom,
} from "../thread/git/commitDraft.ts";
import { compactStatus, quickActionIcon } from "../thread/git/useThreadGitMenu.ts";

const NO_STATUS = Atom.make(AsyncResult.initial<VcsStatusResult | null>()).pipe(
  Atom.withLabel("nitro:draft-git:no-status"),
);

/**
 * apps/mobile's DraftThreadHeader git menu: the project checkout's branch and status with its
 * quick action. Review and More need a saved thread, so they wait for the first message.
 */
export function useDraftGitMenu(
  project: EnvironmentProject | null,
  navigation: StackNavigationProp<DetailRoutes>,
): HeaderMenu | null {
  const m = useMessages();
  const cwd = project === null || project.workspaceRoot === "" ? null : project.workspaceRoot;
  const environmentId = project?.environmentId ?? null;
  const status = AsyncResult.getOrElse(
    useAtomValue<AsyncResult.AsyncResult<VcsStatusResult | null, unknown>>(
      environmentId === null || cwd === null
        ? NO_STATUS
        : vcsEnvironment.status({ environmentId, input: { cwd } }),
    ),
    () => null,
  );
  const canWrite = useEnvironmentScope(environmentId, AuthSourceControlWriteScope);
  const operationLabel = vcsActionLabelText(
    useAtomValue(vcsActionManager.stateAtom({ environmentId, cwd })),
    m,
  );
  if (project === null || environmentId === null || cwd === null) return null;

  const isRepo = status?.isRepo ?? true;
  const tracksRepositories = (project.trackedFolders?.length ?? 0) > 0;
  const repositoriesOnly = !isRepo && tracksRepositories;
  const resolved = isRepo
    ? resolveQuickAction(
        status,
        operationLabel !== null,
        status?.isDefaultRef ?? false,
        status?.hasPrimaryRemote ?? false,
        m,
      )
    : {
        label: m(msg("Git unavailable")),
        disabled: true,
        kind: "show_hint" as const,
        hint: m(msg("This workspace is not a git repository.")),
      };
  const quickAction =
    !canWrite && (resolved.kind === "run_pull" || resolved.kind === "run_action")
      ? {
          ...resolved,
          disabled: true,
          hint: m(msg("This connection cannot change source control.")),
        }
      : resolved;

  const fail = (result: Parameters<typeof commandError>[0]) =>
    alert(mNow(msg("Git action failed")), commandError(result) ?? mNow(msg("An error occurred.")));
  const runQuickAction = async () => {
    if (quickAction.disabled) return;
    if (quickAction.kind === "open_pr") {
      openExistingPullRequest(navigation, { environmentId, projectId: project.id }, status);
      return;
    }
    if (quickAction.kind === "run_pull") {
      const result = await runAtomCommand(
        appAtomRegistry,
        vcsEnvironment.pull,
        { environmentId, input: { cwd } },
        { reportFailure: false },
      );
      if (AsyncResult.isFailure(result)) fail(result);
      return;
    }
    if (quickAction.kind !== "run_action" || !quickAction.action) return;
    if (
      status?.refName &&
      quickAction.action !== "commit" &&
      requiresDefaultBranchConfirmation(quickAction.action, status.isDefaultRef)
    ) {
      alert(
        mNow(msg("Choose a feature branch")),
        mNow(msg("Switch branches before publishing changes from this draft.")),
      );
      return;
    }
    const retainedDraftKeyForAction = retainedCommitDraftKey(environmentId, cwd);
    const retainedDraft = appAtomRegistry.get(retainedDraftsAtom).get(retainedDraftKeyForAction);
    const includesCommit =
      quickAction.action === "commit" ||
      quickAction.action === "commit_push" ||
      quickAction.action === "commit_push_pr";
    let commitPhaseCompleted = false;
    const result = await runAtomCommand(
      appAtomRegistry,
      vcsActionManager.runStackedAction({ environmentId, cwd }),
      {
        actionId: randomUUID(),
        action: quickAction.action,
        projectId: project.id,
        // The server refuses if the checkout moved off the branch this menu showed.
        ...(status?.refName ? { expectedBranch: status.refName } : {}),
        onProgress: (event) => {
          if (
            includesCommit &&
            ((event.kind === "phase_started" && (event.phase === "push" || event.phase === "pr")) ||
              (event.kind === "action_failed" && (event.phase === "push" || event.phase === "pr")))
          ) {
            commitPhaseCompleted = true;
          }
        },
      },
      { reportFailure: false },
    );
    if (AsyncResult.isFailure(result)) {
      if (commitPhaseCompleted) {
        appAtomRegistry.update(retainedDraftsAtom, (entries) =>
          clearRetainedCommitDraft(entries, retainedDraftKeyForAction, retainedDraft),
        );
      }
      fail(result);
      return;
    }
    if (includesCommit && result.value.commit.status === "created") {
      appAtomRegistry.update(retainedDraftsAtom, (entries) =>
        clearRetainedCommitDraft(entries, retainedDraftKeyForAction, retainedDraft),
      );
    }
    const { title, description } = result.value.toast;
    const dismiss = showToast({
      message: description ? `${title}\n${description}` : title,
      actionTitle: "",
      onAction: () => {},
      onDismiss: () => {},
    });
    setTimeout(dismiss, 5_000);
  };

  const afterFirstMessage = m(msg("Available after the first message"));
  return {
    id: "git",
    title: m(msg("Git controls")),
    icon: "point.topleft.down.curvedto.point.bottomright.up",
    items: [
      ...(repositoriesOnly
        ? []
        : [
            {
              id: "git-status",
              title: compactBranchLabel(status?.refName ?? m(msg("Detached HEAD"))),
              icon: "point.topleft.down.curvedto.point.bottomright.up",
              disabled: true,
              subtitle: compactStatus(status, m),
              onPress: () => {},
            },
            {
              id: "git-quick-action",
              title: quickAction.label,
              icon: quickActionIcon(quickAction.kind, quickAction.action),
              disabled: quickAction.disabled,
              ...(quickAction.disabled
                ? { subtitle: quickAction.hint ?? m(msg("This action is unavailable.")) }
                : {}),
              onPress: () => void runQuickAction(),
            },
          ]),
      {
        id: "git-review",
        title: m(msg("Review changes")),
        icon: "text.bubble",
        disabled: true,
        subtitle: afterFirstMessage,
        onPress: () => {},
      },
      {
        id: "git-more",
        title: m(msg({ context: "menu item that opens more git actions" })`More`),
        icon: "ellipsis",
        disabled: true,
        subtitle: afterFirstMessage,
        onPress: () => {},
      },
    ],
  };
}
