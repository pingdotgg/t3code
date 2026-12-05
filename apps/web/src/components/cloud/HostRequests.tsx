import { MonitorSmartphoneIcon } from "lucide-react";
import { T } from "gt-react";
import { useEffect } from "react";

import {
  refreshManagedRelayHostRequests,
  refreshManagedTunnelUsage,
  useManagedRelayHostRequests,
} from "../../cloud/managedRelayState";
import { ClerkUserProfileRow } from "../clerk/ClerkUserProfilePage";
import { HostRequestRow, useHostRequestDecision } from "./HostRequestRow";

const APPROVED_POLL_INTERVAL_MS = 10_000;

/** Pending and approved-but-not-yet-connected machines on the account page. */
export function T3ConnectPendingMachines() {
  const requests = useManagedRelayHostRequests();
  const decision = useHostRequestDecision(requests.accountId);
  const open = (requests.data ?? []).filter(
    (request) => request.status === "pending" || request.status === "approved",
  );
  const hasApproved = open.some((request) => request.status === "approved");

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to window focus/visibility and a poll timer while approved requests wait to connect
  useEffect(() => {
    if (!requests.accountId) return;
    const refresh = () => {
      refreshManagedRelayHostRequests();
      if (hasApproved) refreshManagedTunnelUsage();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisibilityChange);
    const interval = hasApproved
      ? window.setInterval(() => {
          if (document.visibilityState !== "hidden") refresh();
        }, APPROVED_POLL_INTERVAL_MS)
      : undefined;
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (interval !== undefined) window.clearInterval(interval);
    };
  }, [requests.accountId, hasApproved]);

  if (open.length === 0) return null;
  return (
    <section className="border-t py-4" aria-labelledby="t3-connect-pending-machines">
      <h3 id="t3-connect-pending-machines" className="text-sm font-medium text-foreground">
        <T>Machines waiting to join</T>
      </h3>
      <ul className="mt-2">
        {open.map((request) => (
          <ClerkUserProfileRow
            key={request.requestId}
            icon={<MonitorSmartphoneIcon className="size-4" />}
          >
            <HostRequestRow
              request={request}
              pending={decision.pendingFor(request.requestId)}
              disabled={decision.busy}
              onDecide={(choice) => void decision.decide(request, choice)}
            />
          </ClerkUserProfileRow>
        ))}
      </ul>
    </section>
  );
}
