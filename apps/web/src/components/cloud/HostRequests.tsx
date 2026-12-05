import { MonitorSmartphoneIcon } from "lucide-react";
import { T } from "gt-react";
import { useEffect, useRef } from "react";

import {
  refreshManagedRelayHostRequests,
  refreshManagedTunnelUsage,
  useManagedRelayHostRequests,
} from "../../cloud/managedRelayState";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { useAtomCommand } from "../../state/use-atom-command";
import { ClerkUserProfileRow } from "../clerk/ClerkUserProfilePage";
import { HostRequestRow, useHostRequestDecision } from "./HostRequestRow";

const VISIBLE_POLL_INTERVAL_MS = 10_000;

/** Pending and approved-but-not-yet-connected machines on the account page. */
export function T3ConnectPendingMachines() {
  const requests = useManagedRelayHostRequests();
  const decision = useHostRequestDecision(requests.accountId);
  const refreshRelayEnvironments = useAtomCommand(relayEnvironmentDiscovery.refreshAfterMutation, {
    reportFailure: false,
  });
  const refreshedLinkedIdsRef = useRef<{
    readonly accountId: string | null;
    readonly ids: Set<string>;
  }>({ accountId: null, ids: new Set() });
  const open = (requests.data ?? []).filter(
    (request) => request.status === "pending" || request.status === "approved",
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls host requests while this account page is visible and refreshes on focus/visibility
  useEffect(() => {
    if (!requests.accountId) return;
    const refresh = () => {
      refreshManagedRelayHostRequests();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") refresh();
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", onVisibilityChange);
    const interval = window.setInterval(() => {
      if (document.visibilityState !== "hidden") refresh();
    }, VISIBLE_POLL_INTERVAL_MS);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.clearInterval(interval);
    };
  }, [requests.accountId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes external environment queries once per newly observed linked request (including first-seen linked)
  useEffect(() => {
    if (!requests.accountId || !requests.data) {
      if (refreshedLinkedIdsRef.current.accountId !== requests.accountId) {
        refreshedLinkedIdsRef.current = { accountId: requests.accountId, ids: new Set() };
      }
      return;
    }
    if (refreshedLinkedIdsRef.current.accountId !== requests.accountId) {
      refreshedLinkedIdsRef.current = { accountId: requests.accountId, ids: new Set() };
    }
    const seen = refreshedLinkedIdsRef.current.ids;
    let sawNewLinked = false;
    for (const request of requests.data) {
      if (request.status === "linked" && !seen.has(request.requestId)) {
        seen.add(request.requestId);
        sawNewLinked = true;
      }
    }
    if (sawNewLinked) {
      refreshManagedTunnelUsage();
      void refreshRelayEnvironments();
    }
  }, [requests.accountId, requests.data, refreshRelayEnvironments]);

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
