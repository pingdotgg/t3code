import type { PullRequestAction, PullRequestDetail, PullRequestUpdateMethod } from "@t3tools/contracts/pullRequest";
import { sourceControlClients } from "@t2code/client-runtime/source-control-clients";
import { runAtomCommand } from "@t2code/client-runtime/state/runtime";
import type { PullRequestAction, PullRequestDetail, PullRequestUpdateMethod } from "@t2code/contracts";
import { msg, select } from "gt-i18n";
import { useCallback, useMemo, useRef, useState } from "react";

import { m as mNow, type MessageResolver } from "../../i18n/messages.ts";
import { commandError, pullRequests } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { confirmAction, showAlert } from "../../ui/uikit.ts";
import { pullRequestTarget, type PullRequestParams } from "./pullRequestDiff.ts";
import type { PullRequestPermissions } from "./pullRequestPermissions.ts";
import { canPerformPullRequestAction } from "@t3tools/client-runtime/pull-request-actions";
import { changeRequestTermKind } from "./pullRequestPresentation.ts";

export { changeRequestTermKind };

/** The host's noun: pull request, merge request or change request. */
export function changeRequestTerm(provider: string | undefined) {
  return sourceControlClients.get(provider).changeRequest.singular;
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** apps/mobile's pullRequestActionLabel. */
export function pullRequestActionLabel(
  action: PullRequestAction,
  termNoun: string,
  resolve: MessageResolver,
): string {
  const term = changeRequestTermKind(termNoun);
  switch (action) {
    case "merge":
      return resolve(
        msg`Merge ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}`,
      );
    case "ready":
      return resolve(msg("Mark ready for review"));
    case "draft":
      return resolve(msg("Convert to draft"));
    case "close":
      return resolve(
        msg`Close ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}`,
      );
    case "reopen":
      return resolve(
        msg`Reopen ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}`,
      );
    case "update-branch":
      return resolve(msg("Update branch"));
    case "enable-auto-merge":
      return resolve(msg("Enable auto-merge"));
    case "disable-auto-merge":
      return resolve(msg("Disable auto-merge"));
    case "revert":
      return resolve(
        msg`Create revert ${select({ term }, { mr: "merge request", cr: "change request", other: "pull request" })}`,
      );
    case "delete-branch":
      return resolve(msg("Delete branch"));
    case "approve-workflows":
      return resolve(msg("Approve workflows"));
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
  const canWrite = permissions.canWrite;
  const available = useCallback(
    (action: PullRequestAction) =>
      pr !== null && !busy && canWrite && canPerformPullRequestAction(pr, action),
    [busy, canWrite, pr],
  );
  const perform = useCallback(
    async (action: PullRequestAction, updateMethod?: PullRequestUpdateMethod) => {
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
        showAlert(
          mNow(
            msg`Couldn't update this ${select({ term: changeRequestTermKind(term) }, { mr: "merge request", cr: "change request", other: "pull request" })}`,
          ),
          failure,
        );
        return;
      }
      refreshPullRequest(params);
    },
    [available, params, term],
  );
  const confirm = useCallback(
    (action: PullRequestAction, title: string, message: string) =>
      void confirmAction({
        title,
        message,
        actionTitle: title,
        destructive: action === "close" || action === "delete-branch",
      }).then((confirmed) => {
        if (confirmed) void perform(action);
      }),
    [perform],
  );
  const confirmClose = useCallback(
    () =>
      confirm(
        "close",
        pullRequestActionLabel("close", term, mNow),
        mNow(
          msg`Close this ${select({ term: changeRequestTermKind(term) }, { mr: "merge request", cr: "change request", other: "pull request" })} without merging its changes?`,
        ),
      ),
    [confirm, term],
  );
  return useMemo(
    () => ({ available, perform, confirm, confirmClose, busy, term }),
    [available, busy, confirm, confirmClose, perform, term],
  );
}

export type PullRequestActionState = ReturnType<typeof usePullRequestAction>;
