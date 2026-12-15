import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  hostRequestObservedLabel,
  verifiedHostRequestCode,
  type HostRequestDecision,
} from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { RelayHostRequest } from "@t3tools/contracts/relay";
import { MonitorSmartphoneIcon } from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { useState } from "react";

import {
  decideManagedRelayHostRequestCommand,
  useManagedRelayHostRequests,
} from "../../cloud/managedRelayState";
import { relayFailureReason } from "../../cloud/relayFailureReason";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

/** Machines asking to join this account through `t3 connect --for`. Hidden when there are none. */
export function T3ConnectHostRequests() {
  const gt = useGT();
  const m = useMessages();
  const now = Date.parse(`${useNowMinute()}:00.000Z`);
  const requests = useManagedRelayHostRequests();
  const decide = useAtomCommand(decideManagedRelayHostRequestCommand, { reportFailure: false });
  const [pendingId, setPendingId] = useState<string | null>(null);

  const run = async (request: RelayHostRequest, decision: HostRequestDecision) => {
    if (!requests.accountId || pendingId) return;
    setPendingId(request.requestId);
    const result = await decide({ accountId: requests.accountId, request, decision });
    setPendingId(null);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const cause = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: decision === "approve" ? gt`Could not add machine` : gt`Could not reject machine`,
      description:
        relayFailureReason(cause, m) ?? thrownErrorMessage(cause, m) ?? gt`Try again in a moment.`,
    });
  };

  const list = requests.data ?? [];
  if (list.length === 0 && !requests.error) return null;
  return (
    <section className="border-t py-4" aria-labelledby="t3-connect-host-requests">
      <h3 id="t3-connect-host-requests" className="text-sm font-medium text-foreground">
        <T>Machines waiting to join</T>
      </h3>
      {requests.error ? (
        <div className="mt-2 flex items-start justify-between gap-4 text-xs" role="alert">
          <p className="min-w-0 text-destructive-foreground">{requests.error}</p>
          <Button type="button" size="sm" variant="outline" onClick={requests.refresh}>
            <T>Retry</T>
          </Button>
        </div>
      ) : null}
      <ul className="mt-2">
        {list.map((request) => {
          const code = verifiedHostRequestCode(request);
          const observed = hostRequestObservedLabel(request);
          const { hostName, platform, arch, version } = request.reported;
          const busy = pendingId !== null;
          return (
            <li
              key={request.requestId}
              className="flex items-start gap-3 rounded-lg border border-border/80 bg-card/50 p-3"
            >
              <span className="mt-0.5 text-muted-foreground">
                <MonitorSmartphoneIcon className="size-4" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-start gap-4">
                  <div className="min-w-0 flex-1 text-xs leading-4.5 text-muted-foreground">
                    <h4 className="truncate text-sm font-medium text-foreground">{hostName}</h4>
                    <p className="mt-1">
                      <T>
                        Reported: <Var>{platform}</Var> <Var>{arch}</Var>, mncode{" "}
                        <Var>{version}</Var>
                      </T>
                    </p>
                    {observed ? (
                      <p>
                        <T>
                          Seen from <Var>{observed}</Var>
                        </T>
                      </p>
                    ) : null}
                    <p>
                      <T>
                        Requested <Var>{formatRelativeTimeLabel(request.createdAt, now, m)}</Var>
                      </T>
                    </p>
                  </div>
                  <div className="flex shrink-0 gap-2">
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={() => void run(request, "reject")}
                    >
                      <T>Reject</T>
                    </Button>
                    {request.status === "pending" && code ? (
                      <Button
                        size="sm"
                        disabled={busy}
                        onClick={() => void run(request, "approve")}
                      >
                        <T>Add machine</T>
                      </Button>
                    ) : null}
                  </div>
                </div>
                {code ? (
                  <p className="mt-2 font-mono text-sm text-foreground">{code}</p>
                ) : (
                  <p className="mt-2 text-xs text-destructive-foreground" role="alert">
                    <T>This request's key does not match. Reject it.</T>
                  </p>
                )}
                {code ? (
                  <p className="text-xs text-muted-foreground" role="status">
                    {request.status === "pending" ? (
                      <T>Add it only if the machine shows this code.</T>
                    ) : (
                      <T>Waiting for the machine to connect</T>
                    )}
                  </p>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
