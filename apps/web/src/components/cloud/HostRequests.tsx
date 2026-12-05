import { MonitorSmartphoneIcon } from "lucide-react";
import { T } from "gt-react";

import { useManagedRelayHostRequests } from "../../cloud/managedRelayState";
import { ClerkUserProfileRow } from "../clerk/ClerkUserProfilePage";
import { HostRequestRow, useHostRequestDecision } from "./HostRequestRow";

/** Pending and approved-but-not-yet-connected machines on the account page. */
export function T3ConnectPendingMachines() {
  const requests = useManagedRelayHostRequests();
  const decision = useHostRequestDecision(requests.accountId);
  const open = (requests.data ?? []).filter(
    (request) => request.status === "pending" || request.status === "approved",
  );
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
