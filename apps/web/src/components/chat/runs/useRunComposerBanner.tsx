import { runSpendView, type RunStatus } from "@t3tools/client-runtime/runs/presentation";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, PluginRun } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { CircleStopIcon, HourglassIcon, WifiOffIcon } from "lucide-react";

import { environmentCatalog } from "~/connection/catalog";
import { useEnvironment } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";

import { Button } from "../../ui/button";
import { stackedThreadToast, toastManager } from "../../ui/toast";
import type { ComposerBannerStackItem } from "../ComposerBannerStack";
import { useRunBudgetText, useRunStatusLabel } from "./runCopy";
import { runBudget } from "./runView.logic";
import { useRunWavesMerged } from "./useRunStatus";

/**
 * @public
 * Without a run it returns null and subscribes to no run state.
 */
export function useRunComposerBanner(input: {
  readonly run: PluginRun | null;
  readonly status: RunStatus | null;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
}): ComposerBannerStackItem | null {
  const { run, status, environmentId, environmentLabel } = input;
  const gt = useGT();
  const statusLabel = useRunStatusLabel(status, environmentLabel);
  const budget = useRunBudgetText(run === null ? null : runBudget(runSpendView(run)));
  const waves = useRunWavesMerged(environmentId, run?.slug ?? null);
  const environmentEnabled =
    useEnvironment(run === null ? null : environmentId)?.entry.enabled !== false;
  const retryEnvironment = useAtomCommand(environmentCatalog.retryNow, { reportFailure: false });
  const setEnvironmentEnabled = useAtomCommand(environmentCatalog.setEnabled, {
    reportFailure: false,
  });

  const retryNow = async () => {
    // A retry does nothing while the environment is switched off.
    const result = environmentEnabled
      ? await retryEnvironment(environmentId)
      : await setEnvironmentEnabled({ environmentId, enabled: true });
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not reconnect environment"),
          description: error instanceof Error ? error.message : gt("Failed to reconnect."),
        }),
      );
    }
  };

  if (run === null || status === null) return null;
  const id = `run:${environmentId}:${run.slug}:${status.kind}`;
  const retryAction = (
    <Button size="xs" variant="ghost" onClick={() => void retryNow()}>
      {gt("Retry now")}
    </Button>
  );
  const unreachableDetail = gt("It was running when last seen. Sending resumes when it's back.");

  switch (status.kind) {
    case "rate-limited":
      return {
        id,
        variant: "warning",
        group: "attention",
        icon: <HourglassIcon />,
        title: statusLabel,
        description: gt(
          "Claude's usage window on {environment} is spent. Messages are still delivered, but the run can't act on them until the window resets.",
          { environment: environmentLabel },
        ),
      };
    case "offline":
      return {
        id,
        variant: "default",
        group: "environment",
        icon: <WifiOffIcon />,
        title: statusLabel,
        description: unreachableDetail,
        actions: retryAction,
      };
    case "reconnecting":
      return {
        id,
        variant: "warning",
        group: "environment",
        icon: <WifiOffIcon />,
        title: gt("Reconnecting to {environment}…", { environment: environmentLabel }),
        description: unreachableDetail,
        actions: retryAction,
      };
    case "closed":
      return {
        id,
        variant: "default",
        group: "attention",
        icon: <CircleStopIcon />,
        title: gt("Pair closed"),
        description:
          waves === null
            ? budget.text
            : gt("{settled} of {total} waves merged, {budget}", {
                settled: waves.settled,
                total: waves.total,
                budget: budget.text,
              }),
      };
    default:
      return null;
  }
}
