import * as AsyncResult from "effect/reactivity/AsyncResult";
import { errorDisplayMessage } from "@t2code/client-runtime/errors";
import * as Dialog from "../../components/ui/Dialog";
import { useAtomRefresh } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t2code/client-runtime/state/runtime";
import { sourceControlClients } from "@t2code/client-runtime/source-control-clients";
import { changeRequestTermKind } from "../../lib/changeRequestTerm";
import type { PullRequestAction, PullRequestDetail, PullRequestUpdateMethod } from "@t3tools/contracts/pullRequest";
import type { PullRequestAction, PullRequestDetail, PullRequestUpdateMethod } from "@t2code/contracts";
import { useGT, useMessages, select } from "gt-react-native";
import { useRef, useState } from "react";
import { composerPullRequests } from "../../state/pull-requests";
import { useAtomCommand } from "../../state/use-atom-command";
import { canPerformPullRequestAction } from "@t3tools/client-runtime/pull-request-actions";
import { pullRequestActionLabel } from "./pullRequestActions";
import { pullRequestTarget, type PullRequestParams } from "./usePullRequestDiff";
import { usePullRequestPermissions } from "./usePullRequestPermissions";

export function usePullRequestAction(params: PullRequestParams, pr: PullRequestDetail | null) {
  const target = pullRequestTarget(params);
  const gt = useGT();
  const m = useMessages();
  const permissions = usePullRequestPermissions(params, pr);
  const run = useAtomCommand(composerPullRequests.runAction, { reportFailure: false });
  const refreshActivity = useAtomRefresh(composerPullRequests.activity(target));
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const available = (action: PullRequestAction) =>
    pr !== null && !busy && permissions.canWrite && canPerformPullRequestAction(pr, action);
  const perform = async (action: PullRequestAction, updateMethod?: PullRequestUpdateMethod) => {
    if (pending.current || !available(action)) return;
    pending.current = true;
    setBusy(true);
    const response = await run({
      ...target,
      input: { ...target.input, action, ...(updateMethod ? { updateMethod } : {}) },
    });
    pending.current = false;
    setBusy(false);
    if (AsyncResult.isFailure(response)) {
      const cause = squashAtomCommandFailure(response);
      Dialog.alert(
        gt`Couldn't update this ${select(
          { term: changeRequestTermKind(sourceControlClients.get(pr?.provider).changeRequest) },
          {
            mr: "merge request",
            cr: "change request",
            other: "pull request",
          },
        )}`,
        cause instanceof Error ? (errorDisplayMessage(cause, m) ?? cause.message) : gt`Try again.`,
      );
      return;
    }
    refreshActivity();
  };
  const confirm = (action: PullRequestAction, title: string, message: string) =>
    Dialog.alert(title, message, [
      { text: gt`Cancel`, style: "cancel" },
      {
        text: title,
        style: action === "close" || action === "delete-branch" ? "destructive" : "default",
        onPress: () => void perform(action),
      },
    ]);
  const confirmClose = () => {
    const terminology = sourceControlClients.get(pr?.provider).changeRequest;
    confirm(
      "close",
      pullRequestActionLabel("close", terminology, m),
      gt`Close this ${select(
        { term: changeRequestTermKind(terminology) },
        {
          mr: "merge request",
          cr: "change request",
          other: "pull request",
        },
      )} without merging its changes?`,
    );
  };
  return { available, perform, confirm, confirmClose, busy };
}
