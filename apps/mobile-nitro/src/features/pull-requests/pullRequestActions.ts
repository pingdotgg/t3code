import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  PullRequestAction,
  PullRequestDetail,
  PullRequestUpdateMethod,
} from "@t3tools/contracts";
import { useRef, useState } from "react";

import { commandError, pullRequests } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { confirmAction, showAlert } from "../../ui/uikit.ts";
import { pullRequestTarget, type PullRequestParams } from "./pullRequestDiff.ts";
import type { PullRequestPermissions } from "./pullRequestPermissions.ts";
import { canPerformPullRequestAction } from "./pullRequestPresentation.ts";

/** The host's noun: pull request, merge request or change request. */
export function changeRequestTerm(provider: string | undefined) {
  return sourceControlClients.get(provider).changeRequest.singular;
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** apps/mobile's pullRequestActionLabel. */
export function pullRequestActionLabel(action: PullRequestAction, term: string): string {
  switch (action) {
    case "merge":
      return `Merge ${term}`;
    case "ready":
      return "Mark ready for review";
    case "draft":
      return "Convert to draft";
    case "close":
      return `Close ${term}`;
    case "reopen":
      return `Reopen ${term}`;
    case "update-branch":
      return "Update branch";
    case "enable-auto-merge":
      return "Enable auto-merge";
    case "disable-auto-merge":
      return "Disable auto-merge";
    case "revert":
      return `Create revert ${term}`;
    case "delete-branch":
      return "Delete branch";
    case "approve-workflows":
      return "Approve workflows";
  }
}

export const PR_ACTION_ICONS = {
  merge: "arrow.triangle.merge",
  ready: "checkmark.circle",
  draft: "pencil",
  close: "xmark",
  reopen: "arrow.clockwise",
  "update-branch": "arrow.up.circle",
  "enable-auto-merge": "clock",
  "disable-auto-merge": "xmark",
  revert: "arrow.uturn.backward",
  "delete-branch": "trash",
  "approve-workflows": "checkmark",
} as const satisfies Record<PullRequestAction, string>;

export const titleCase = capitalized;

export function refreshPullRequest(params: PullRequestParams) {
  const target = pullRequestTarget(params);
  appAtomRegistry.refresh(pullRequests.detail(target));
  appAtomRegistry.refresh(pullRequests.activity(target));
}

/** apps/mobile's usePullRequestAction: one state action at a time, failures in an alert. */
export function usePullRequestAction(
  params: PullRequestParams,
  pr: PullRequestDetail | null,
  permissions: PullRequestPermissions,
) {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const term = changeRequestTerm(pr?.provider);
  const available = (action: PullRequestAction) =>
    pr !== null && !busy && permissions.canWrite && canPerformPullRequestAction(pr, action);
  const perform = async (action: PullRequestAction, updateMethod?: PullRequestUpdateMethod) => {
    if (pending.current || !available(action)) return;
    pending.current = true;
    setBusy(true);
    const target = pullRequestTarget(params);
    const result = await runAtomCommand(
      appAtomRegistry,
      pullRequests.runAction,
      {
        ...target,
        input: { ...target.input, action, ...(updateMethod ? { updateMethod } : {}) },
      },
      { reportFailure: false },
    );
    pending.current = false;
    setBusy(false);
    const failure = commandError(result);
    if (failure !== null) {
      showAlert(`Couldn't update this ${term}`, failure);
      return;
    }
    refreshPullRequest(params);
  };
  const confirm = (action: PullRequestAction, title: string, message: string) =>
    void confirmAction({
      title,
      message,
      actionTitle: title,
      destructive: action === "close" || action === "delete-branch",
    }).then((confirmed) => {
      if (confirmed) void perform(action);
    });
  const confirmClose = () =>
    confirm(
      "close",
      pullRequestActionLabel("close", term),
      `Close this ${term} without merging its changes?`,
    );
  return { available, perform, confirm, confirmClose, busy, term };
}

export type PullRequestActionState = ReturnType<typeof usePullRequestAction>;
