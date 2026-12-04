import type { TimestampFormat } from "@t3tools/contracts/settings";
import { msg, T, Var, plural, part } from "gt-react";

import { useClientSettings } from "../hooks/useSettings";
import { m } from "../i18n/messages";
import { type SlowRpcAckRequest, subscribeSlowRpcAckRequests } from "../rpc/requestLatencyState";
import { useEnvironments } from "../state/environments";
import { toastManager } from "./ui/toast";

function describeSlowRequests(requests: ReadonlyArray<SlowRpcAckRequest>): string {
  const count = requests.length;
  const thresholdSeconds = Math.round(
    Math.min(...requests.map((request) => request.thresholdMs)) / 1000,
  );

  return m(
    msg`${plural(
      { count },
      {
        one: part`${{ count }} request`,
        other: part`${{ count }} requests`,
      },
    )} waiting longer than ${{ thresholdSeconds }}s.`,
  );
}

function formatStartedAt(startedAt: string, timestampFormat: TimestampFormat): string {
  return new Date(startedAt).toLocaleTimeString(
    undefined,
    timestampFormat === "locale" ? undefined : { hour12: timestampFormat === "12-hour" },
  );
}

function SlowRequestDetails({ requests }: { requests: ReadonlyArray<SlowRpcAckRequest> }) {
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { environments } = useEnvironments();
  const environmentLabels = new Map<string, string>(
    environments.map((environment) => [environment.environmentId, environment.label]),
  );

  return (
    <ul className="space-y-2.5 text-meta text-muted-foreground">
      {requests.map((request) => {
        // Name the environment by its label rather than its id.
        const environmentLabel = request.environmentId
          ? environmentLabels.get(request.environmentId)
          : undefined;
        const label = environmentLabel ? request.method : request.tag;
        return (
          <li
            className="min-w-0 border-border border-b pb-2 last:border-b-0 last:pb-0"
            key={request.requestId}
          >
            <div className="wrap-break-word text-foreground">{label}</div>
            {environmentLabel ? <div className="mt-0.5">{environmentLabel}</div> : null}
            <div className="mt-0.5 text-caption text-dim-foreground">
              <T>
                Started <Var>{formatStartedAt(request.startedAt, timestampFormat)}</Var>
              </T>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/** One warning toast that tracks the set of slow requests while any are outstanding. */
export function startSlowRpcRequestToasts(): () => void {
  let toastId: ReturnType<typeof toastManager.add> | null = null;

  const unsubscribe = subscribeSlowRpcAckRequests((slowRequests) => {
    if (slowRequests.length === 0) {
      if (toastId !== null) {
        toastManager.close(toastId);
        toastId = null;
      }
      return;
    }

    const nextToast = {
      data: {
        expandableContent: <SlowRequestDetails requests={slowRequests} />,
        expandableDescriptionTrigger: true,
        expandableLabels: { collapse: m(msg("Hide requests")), expand: m(msg("Show requests")) },
      },
      description: describeSlowRequests(slowRequests),
      timeout: 0,
      title: m(msg("Some requests are slow")),
      type: "warning" as const,
    };

    if (toastId === null) {
      toastId = toastManager.add(nextToast);
    } else {
      toastManager.update(toastId, nextToast);
    }
  });

  return () => {
    unsubscribe();
    if (toastId !== null) toastManager.close(toastId);
  };
}
