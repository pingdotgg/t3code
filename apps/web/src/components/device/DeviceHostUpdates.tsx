import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DeviceHostId, DeviceServiceState } from "@t3tools/contracts/device";
import { T, useGT } from "gt-react";
import { useState } from "react";
import { Button } from "~/components/ui/button";
import { deviceEnvironment } from "~/state/device";
import { useAtomCommand } from "~/state/use-atom-command";

export function DeviceHostUpdates({
  state,
  environmentId,
  activeHostId,
}: {
  state: DeviceServiceState;
  environmentId: EnvironmentId;
  /** Host of the device on screen; other hosts' updates stay in the picker. */
  activeHostId?: DeviceHostId | undefined;
}) {
  const gt = useGT();
  const retry = useAtomCommand(deviceEnvironment.list);
  const [pending, setPending] = useState<string | null>(null);
  if (state.hostStatus === "disabled") return null;
  return (
    <div className="space-y-2">
      {state.hosts.map((host) => {
        if (activeHostId !== undefined && host.id !== activeHostId) return null;
        const status = state.hostStatuses[host.id];
        if (!status || !["installing", "starting", "failed"].includes(status.status)) return null;
        const failed = status.status === "failed";
        const platformFailure =
          status.detail &&
          host.platforms.some(
            (platform) => !platform.available && platform.reason === status.detail,
          );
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
              {failed && !platformFailure ? (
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
          </div>
        );
      })}
    </div>
  );
}
