import { findErrorTraceId, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { describeHostRequest } from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { RelayHostRequest } from "@t3tools/contracts/relay";
import { MonitorSmartphoneIcon } from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { useRef, useState } from "react";

import {
  approveManagedRelayHostRequestCommand,
  rejectManagedRelayHostRequestCommand,
  useManagedRelayHostRequests,
} from "../../cloud/managedRelayState";
import { relayFailureReason } from "../../cloud/relayFailureReason";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { useAtomCommand } from "../../state/use-atom-command";
import { useNowMinute } from "../../hooks/useNowMinute";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { ClerkUserProfileRow } from "../clerk/ClerkUserProfilePage";

type HostRequestDecision = "approve" | "reject";

function observedLabel(request: RelayHostRequest): string | null {
  const observed = request.observed;
  if (!observed) return null;
  const place = [observed.city, observed.country].filter(Boolean).join(", ");
  return [place, observed.asOrganization].filter(Boolean).join(" · ") || null;
}

/**
 * One machine asking to join the account. Presentational: the caller owns the decision.
 * Words are computed here from the key, so a relay cannot choose what the user compares.
 */
function HostRequestRow(props: {
  readonly request: RelayHostRequest;
  readonly pending: HostRequestDecision | null;
  readonly disabled?: boolean;
  readonly onDecide: (decision: HostRequestDecision) => void;
}) {
  const { request } = props;
  const gt = useGT();
  const m = useMessages();
  const { words, keyMatches } = describeHostRequest(request);
  const observed = observedLabel(request);
  const busy = props.pending !== null || props.disabled === true;
  const now = Date.parse(useNowMinute());
  return (
    <ClerkUserProfileRow icon={<MonitorSmartphoneIcon className="size-4" />}>
      <div className="flex flex-col gap-2">
        <div className="flex items-start gap-4">
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-sm leading-4.5 font-medium text-foreground">
              {request.reported.hostName}
            </h3>
            <p className="mt-1 text-xs leading-4.5 text-muted-foreground">
              <T>
                Reported by the machine: <Var>{request.reported.platform}</Var>{" "}
                <Var>{request.reported.arch}</Var> · T3 Code <Var>{request.reported.version}</Var>
              </T>
            </p>
            {observed ? (
              <p className="text-xs leading-4.5 text-muted-foreground">
                <T>
                  Seen by T3 Connect: <Var>{observed}</Var>
                </T>
              </p>
            ) : null}
            <p className="text-xs leading-4.5 text-muted-foreground">
              <T>
                Requested <Var>{formatRelativeTimeLabel(request.createdAt, now, m)}</Var> · last
                contact <Var>{formatRelativeTimeLabel(request.lastSeenAt, now, m)}</Var>
              </T>
            </p>
          </div>
          {request.status === "pending" ? (
            <div className="flex shrink-0 gap-2">
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => props.onDecide("reject")}
              >
                {props.pending === "reject" ? gt`Rejecting…` : gt`Reject`}
              </Button>
              <Button
                size="sm"
                disabled={busy || !keyMatches}
                onClick={() => props.onDecide("approve")}
              >
                {props.pending === "approve" ? gt`Adding…` : gt`Add machine`}
              </Button>
            </div>
          ) : request.status === "approved" ? (
            <div className="flex shrink-0 items-center gap-2">
              <span className="text-xs text-muted-foreground" role="status">
                <T>Waiting for the machine to connect</T>
              </span>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => props.onDecide("reject")}
              >
                {props.pending === "reject" ? gt`Removing…` : gt`Undo`}
              </Button>
            </div>
          ) : null}
        </div>
        <p className="font-mono text-sm text-foreground" aria-label={gt`Verification words`}>
          {words.join(" ")}
        </p>
        {keyMatches ? (
          <p className="text-xs leading-4.5 text-muted-foreground">
            <T>
              Add it only if these words match the ones shown on the machine. Anyone signed in to
              this account can then control it as the user who ran setup.
            </T>
          </p>
        ) : (
          <p className="text-xs leading-4.5 text-destructive-foreground" role="alert">
            <T>This request's key does not match its fingerprint. Reject it.</T>
          </p>
        )}
      </div>
    </ClerkUserProfileRow>
  );
}

/** Decides a request and reports the outcome. Shared by the account page and other callers. */
function useHostRequestDecision(accountId: string | null) {
  const gt = useGT();
  const m = useMessages();
  const approve = useAtomCommand(approveManagedRelayHostRequestCommand, { reportFailure: false });
  const reject = useAtomCommand(rejectManagedRelayHostRequestCommand, { reportFailure: false });
  const refreshRelayEnvironments = useAtomCommand(relayEnvironmentDiscovery.refreshAfterMutation, {
    reportFailure: false,
  });
  const [pending, setPending] = useState<{
    readonly requestId: string;
    readonly decision: HostRequestDecision;
  } | null>(null);
  const pendingRef = useRef(false);

  const run = async (request: RelayHostRequest, decision: HostRequestDecision) => {
    if (!accountId || pendingRef.current) return;
    pendingRef.current = true;
    setPending({ requestId: request.requestId, decision });
    const result =
      decision === "approve"
        ? await approve({
            accountId,
            requestId: request.requestId,
            hostKeyThumbprint: request.hostKeyThumbprint,
          })
        : await reject({ accountId, requestId: request.requestId });
    pendingRef.current = false;
    setPending(null);
    if (result._tag === "Success") {
      if (decision === "approve") {
        void refreshRelayEnvironments();
        toastManager.add({
          type: "success",
          title: gt`Machine added`,
          description: gt`It will appear online once it connects.`,
        });
      }
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const cause = squashAtomCommandFailure(result);
    console.error("[t3-connect] Could not decide host request", {
      requestId: request.requestId,
      decision,
      traceId: findErrorTraceId(cause),
    });
    toastManager.add({
      type: "error",
      title: decision === "approve" ? gt`Could not add machine` : gt`Could not reject machine`,
      description:
        relayFailureReason(cause) ?? thrownErrorMessage(cause, m) ?? gt`Try again in a moment.`,
    });
  };

  const pendingFor = (requestId: string) =>
    pending?.requestId === requestId ? pending.decision : null;
  return { decide: run, pendingFor, busy: pending !== null };
}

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
          <HostRequestRow
            key={request.requestId}
            request={request}
            pending={decision.pendingFor(request.requestId)}
            disabled={decision.busy}
            onDecide={(choice) => void decision.decide(request, choice)}
          />
        ))}
      </ul>
    </section>
  );
}
