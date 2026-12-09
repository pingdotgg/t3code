import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  PullRequestCheck,
  PullRequestDetail,
  PullRequestRef,
} from "@t3tools/contracts";
import { msg, part, plural } from "gt-react";
import { useState } from "react";

import { m } from "~/i18n/messages";
import { useServerConfigs } from "~/state/entities";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useAtomCommand } from "~/state/use-atom-command";

import { toastManager } from "../ui/toast";

export function usePullRequestCheckCapabilities(
  environmentId: EnvironmentId,
  detail: Pick<PullRequestDetail, "capabilities" | "state" | "viewerPermissions"> | null,
) {
  const serverCapabilities = useServerConfigs().get(environmentId)?.environment.capabilities;
  const canRerunScope = useAtomValue(
    pullRequestEnvironment.rerunChecks.permissionAtom(environmentId),
  );
  const canReadCheckLogs =
    detail?.capabilities.checkLogs === true &&
    (serverCapabilities === undefined || serverCapabilities.pullRequestCheckLogs === true);
  const canRerunChecks =
    canRerunScope &&
    detail?.state === "open" &&
    detail.capabilities.rerunChecks === true &&
    detail.viewerPermissions.rerunChecks !== false &&
    (serverCapabilities === undefined || serverCapabilities.pullRequestRerunChecks === true);
  return { canReadCheckLogs, canRerunChecks };
}

export function usePullRequestRerunChecks({
  environmentId,
  reference,
  onRerunStarted,
}: {
  readonly environmentId: EnvironmentId;
  readonly reference: PullRequestRef;
  readonly onRerunStarted: () => void;
}) {
  const rerunChecks = useAtomCommand(pullRequestEnvironment.rerunChecks, { reportFailure: false });
  const [rerunningKey, setRerunningKey] = useState<string | null>(null);

  const rerun = async (check: PullRequestCheck | null, key?: string) => {
    if (rerunningKey !== null) return;
    setRerunningKey(key ?? (check ? `${check.name}:${check.url ?? ""}` : "__all__"));
    const result = await rerunChecks({
      environmentId,
      input: {
        projectId: reference.projectId,
        repository: reference.repository,
        number: reference.number,
        ...(reference.host === undefined ? {} : { host: reference.host }),
        ...(check === null
          ? {}
          : {
              check: check.name,
              ...(check.url ? { url: check.url } : {}),
            }),
      },
    });
    setRerunningKey(null);
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      const description =
        failure instanceof Error ? (errorDisplayMessage(failure, m) ?? failure.message) : undefined;
      toastManager.add({
        type: "error",
        title: m(msg("Could not re-run checks")),
        ...(description ? { description } : {}),
      });
      return;
    }
    const outcomes = result.value.checks;
    const rerunCount = outcomes.filter((entry) => entry.rerun).length;
    const failures = outcomes.filter((entry) => !entry.rerun);
    if (outcomes.length === 0) {
      toastManager.add({
        type: "info",
        title: m(msg("No failing checks to re-run")),
      });
      return;
    }
    if (rerunCount > 0) onRerunStarted();
    if (failures.length === 0) {
      toastManager.add({
        type: "success",
        title:
          check !== null
            ? m(msg`Re-running ${{ name: check.name }}`)
            : m(
                msg`${plural(
                  { count: rerunCount },
                  {
                    one: part`Re-running ${{ count: rerunCount }} check`,
                    other: part`Re-running ${{ count: rerunCount }} checks`,
                  },
                )}`,
              ),
      });
      return;
    }
    const detailMessage = failures
      .map((entry) => (entry.detail ? `${entry.name}: ${entry.detail}` : entry.name))
      .join("\n");
    toastManager.add({
      type: rerunCount > 0 ? "info" : "error",
      title:
        rerunCount > 0
          ? m(
              msg`${plural(
                { count: rerunCount },
                {
                  one: part`Re-ran ${{ count: rerunCount }} check; some could not be re-run`,
                  other: part`Re-ran ${{ count: rerunCount }} checks; some could not be re-run`,
                },
              )}`,
            )
          : m(msg("Could not re-run checks")),
      ...(detailMessage ? { description: detailMessage } : {}),
    });
  };

  return { rerunningKey, rerun };
}
