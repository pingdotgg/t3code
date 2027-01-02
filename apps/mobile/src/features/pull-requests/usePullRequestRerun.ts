import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  pullRequestRerunAtom,
  rerunPullRequestChecks,
  type PullRequestCheckIdentity,
} from "@t3tools/client-runtime/pull-request-checks";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useGT, useMessages } from "gt-react-native";
import { useContext } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { composerPullRequests } from "../../state/pull-requests";
import { pullRequestTarget, type PullRequestParams } from "./usePullRequestDiff";

/** One re-run at a time per pull request, shared by the checks list and an open log. */
export function usePullRequestRerun(params: PullRequestParams) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const target = pullRequestTarget(params);
  const openRerun = useAtomValue(pullRequestRerunAtom(target));
  const rerun = async (check: PullRequestCheckIdentity | null) => {
    const outcome = await rerunPullRequestChecks(
      registry,
      composerPullRequests.rerunChecks,
      target,
      check,
    );
    if (outcome === null) return;
    if (outcome.kind === "failed") {
      const cause = squashAtomCommandFailure(outcome.result);
      Dialog.alert(
        gt`Couldn't re-run checks`,
        cause instanceof Error ? (errorDisplayMessage(cause, m) ?? cause.message) : undefined,
      );
    } else if (outcome.refused.length > 0) {
      Dialog.alert(
        outcome.rerunCount > 0 ? gt`Some checks could not be re-run` : gt`Couldn't re-run checks`,
        outcome.refusals,
      );
    } else if (outcome.rerunCount === 0) {
      Dialog.alert(gt`No failing checks to re-run`);
    } else if (check !== null) {
      Dialog.alert(gt`Re-running check`, gt`${{ name: check.name }} was queued to re-run.`);
    }
  };
  return { openRerun, rerun };
}
