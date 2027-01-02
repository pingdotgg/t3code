import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  pullRequestCheckCapabilities,
  pullRequestRerunAtom,
  rerunPullRequestChecks,
} from "@t3tools/client-runtime/pull-request-checks";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestCheck,
  PullRequestDetail,
  PullRequestRef,
} from "@t3tools/contracts/pullRequest";
import { msg, part, plural, useMessages } from "gt-react";
import { useContext } from "react";

import { useServerConfigs } from "~/state/entities";
import { pullRequestEnvironment } from "~/state/pullRequests";

import { toastManager } from "../ui/toast";

export function usePullRequestCheckCapabilities(
  environmentId: EnvironmentId,
  detail: Pick<PullRequestDetail, "capabilities" | "state" | "viewerPermissions"> | null,
) {
  const serverCapabilities = useServerConfigs().get(environmentId)?.environment.capabilities;
  const canRerunScope = useAtomValue(
    pullRequestEnvironment.rerunChecks.permissionAtom(environmentId),
  );
  return pullRequestCheckCapabilities({ detail, serverCapabilities, canRerunScope });
}

export function usePullRequestRerunChecks(environmentId: EnvironmentId, reference: PullRequestRef) {
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const { projectId, host, repository, number } = reference;
  const target = {
    environmentId,
    input: { projectId, repository, number, ...(host === undefined ? {} : { host }) },
  };
  const openRerun = useAtomValue(pullRequestRerunAtom(target));

  const rerun = async (check: PullRequestCheck | null) => {
    const outcome = await rerunPullRequestChecks(
      registry,
      pullRequestEnvironment.rerunChecks,
      target,
      check,
    );
    if (outcome === null) return;
    if (outcome.kind === "failed") {
      const failure = squashAtomCommandFailure(outcome.result);
      toastManager.add({
        type: "error",
        title: m(msg("Could not re-run checks")),
        description:
          failure instanceof Error
            ? (errorDisplayMessage(failure, m) ?? failure.message)
            : undefined,
      });
      return;
    }
    const { rerunCount: count, refused, refusals } = outcome;
    if (refused.length > 0) {
      toastManager.add({
        type: count > 0 ? "info" : "error",
        title:
          count > 0 ? m(msg("Some checks could not be re-run")) : m(msg("Could not re-run checks")),
        description: refusals,
      });
    } else if (count === 0) {
      toastManager.add({ type: "info", title: m(msg("No failing checks to re-run")) });
    } else {
      toastManager.add({
        type: "success",
        title:
          check !== null
            ? m(msg`Re-running ${{ name: check.name }}`)
            : m(
                msg`${plural(
                  { count },
                  {
                    one: part`Re-running ${{ count }} check`,
                    other: part`Re-running ${{ count }} checks`,
                  },
                )}`,
              ),
      });
    }
  };

  return { openRerun, rerun };
}
