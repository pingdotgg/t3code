import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DeviceServiceState } from "@t3tools/contracts/device";
import { T, useGT } from "gt-react";
import { X } from "lucide-react";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { deviceEnvironment } from "~/state/device";
import { useAtomCommand } from "~/state/use-atom-command";

type HostStatus = DeviceServiceState["hostStatuses"][string];
type DismissedFailures = Readonly<Record<string, string>>;

const hostFailureKey = (status: HostStatus | undefined) =>
  status?.status === "failed" ? (status.detail ?? "") : null;

const dismissalKey = (environmentId: EnvironmentId, hostId: string) =>
  `${environmentId}\u0000${hostId}`;

export const dismissHostFailure = (
  dismissed: DismissedFailures,
  environmentId: EnvironmentId,
  hostId: string,
  failure: string,
): DismissedFailures => ({ ...dismissed, [dismissalKey(environmentId, hostId)]: failure });

// A dismissal hides one failure in one environment; leaving the failed state, a new detail or
// switching environments shows the card again.
export function keepDismissedHostFailures(
  dismissed: DismissedFailures,
  environmentId: EnvironmentId,
  statuses: DeviceServiceState["hostStatuses"],
): DismissedFailures {
  const kept = Object.entries(statuses).flatMap(([hostId, status]) => {
    const key = dismissalKey(environmentId, hostId);
    const failure = hostFailureKey(status);
    return failure !== null && dismissed[key] === failure ? [[key, failure] as const] : [];
  });
  return kept.length === Object.keys(dismissed).length ? dismissed : Object.fromEntries(kept);
}

export function DeviceHostUpdates({
  state,
  environmentId,
}: {
  state: DeviceServiceState;
  environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const retry = useAtomCommand(deviceEnvironment.list);
  const [pending, setPending] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<DismissedFailures>({});
  const keptDismissed = keepDismissedHostFailures(dismissed, environmentId, state.hostStatuses);
  if (keptDismissed !== dismissed) setDismissed(keptDismissed);
  if (state.hostStatus === "disabled") return null;
  return (
    <div className="space-y-2">
      {state.hosts.map((host) => {
        const status = state.hostStatuses[host.id];
        if (!status || !["installing", "starting", "failed"].includes(status.status)) return null;
        const failed = status.status === "failed";
        const failureKey = hostFailureKey(status);
        if (
          failureKey !== null &&
          keptDismissed[dismissalKey(environmentId, host.id)] === failureKey
        )
          return null;
        return (
          <div
            key={host.id}
            role={failed ? "alert" : "status"}
            className="flex items-start gap-3 rounded-md border border-border/60 px-3 py-2 text-xs"
          >
            <div className="min-w-0 flex-1">
              <p className="font-medium">{host.label}</p>
              <p className="whitespace-pre-wrap break-words text-muted-foreground">
                {status.detail ??
                  (failed
                    ? gt`Device support could not start.`
                    : status.status === "installing"
                      ? gt`Installing device tools…`
                      : gt`Starting device tools…`)}
              </p>
              {failed ? (
                <p className="mt-1 text-muted-foreground">
                  <T>
                    Check the host connection and network access, then retry. Your device settings
                    are saved.
                  </T>
                </p>
              ) : null}
            </div>
            {failed && state.supportsHostRetry ? (
              <Button
                size="compact"
                variant="outline"
                disabled={pending !== null}
                onClick={() => {
                  setPending(host.id);
                  void retry({ environmentId, input: { retryHostId: host.id } }).finally(() =>
                    setPending(null),
                  );
                }}
              >
                {pending === host.id ? gt`Retrying…` : gt`Retry`}
              </Button>
            ) : null}
            {failureKey !== null ? (
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Dismiss device error`}
                onClick={() =>
                  setDismissed(
                    dismissHostFailure(keptDismissed, environmentId, host.id, failureKey),
                  )
                }
              >
                <X />
              </Button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
