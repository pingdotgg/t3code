import type { GuestRespondRequest, OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import {
  derivePendingThreadRequests,
  type ThreadPendingApproval,
} from "@t3tools/client-runtime/state/thread-requests";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { ApprovalText } from "../chat/ApprovalText";
import { Button } from "../ui/button";

export type GuestRespond = (body: Omit<GuestRespondRequest, "shareId">) => Promise<string | null>;

const CARD = "flex flex-col gap-2 rounded-2xl border border-border bg-card p-3 text-sm";
const GUEST_DECISIONS = ["accept", "decline"] as const;

/**
 * The agent's open approvals, for a full-access guest to answer as the owner would. The server
 * refuses the ones that stay the owner's; their cards say so.
 */
export function GuestPendingRequests({
  projection,
  respond,
}: {
  readonly projection: OrchestrationV2ThreadProjection;
  readonly respond: GuestRespond;
}) {
  // A compact snapshot keeps visible items only in their rows, so both are searched.
  const { approvals } = derivePendingThreadRequests({
    runtimeRequests: projection.runtimeRequests,
    turnItems: [...projection.turnItems, ...projection.visibleTurnItems.map((row) => row.item)],
  });
  if (approvals.length === 0) return null;
  return (
    <div className="flex max-h-[min(24rem,40dvh)] min-w-0 flex-col gap-2 overflow-y-auto overscroll-contain">
      {approvals.map((approval) => (
        <GuestApprovalCard key={approval.requestId} approval={approval} respond={respond} />
      ))}
    </div>
  );
}

function GuestApprovalCard({
  approval,
  respond,
}: {
  readonly approval: ThreadPendingApproval;
  readonly respond: GuestRespond;
}) {
  const gt = useGT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Matches the server's check: a provider that lists its choices must offer both of the guest's.
  const ownerOnly =
    approval.fullAccessOverride !== undefined ||
    approval.pushHooks !== undefined ||
    approval.responseCapability !== "live" ||
    (approval.options !== undefined &&
      !GUEST_DECISIONS.every((decision) =>
        approval.options?.some((option) => option.decision === decision),
      ));
  const answer = async (decision: "accept" | "decline") => {
    setBusy(true);
    setError(await respond({ requestId: approval.requestId, decision }));
    setBusy(false);
  };
  return (
    <section className={CARD} aria-label={gt`The agent asks for approval`}>
      <p className="font-medium">
        <T>The agent asks for approval</T>
      </p>
      {approval.detail ? <ApprovalText text={approval.detail} /> : null}
      {approval.reason ? (
        <p className="text-muted-foreground text-xs [overflow-wrap:anywhere]">{approval.reason}</p>
      ) : null}
      {ownerOnly ? (
        <p className="text-muted-foreground text-xs">
          <T>Only the owner can answer this request.</T>
        </p>
      ) : (
        <div className="flex flex-wrap items-center justify-end gap-1">
          {error !== null ? (
            <p role="alert" className="min-w-0 flex-1 text-destructive text-xs">
              {error}
            </p>
          ) : null}
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={busy}
            onClick={() => void answer("decline")}
          >
            <T context="verb, decline an approval">Decline</T>
          </Button>
          <Button size="xs" disabled={busy} onClick={() => void answer("accept")}>
            <T context="verb, approve once">Approve</T>
          </Button>
        </div>
      )}
    </section>
  );
}
