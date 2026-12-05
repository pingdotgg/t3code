import type { ProviderApprovalDecision, RuntimeRequestId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, ShieldCheckIcon, TriangleAlertIcon } from "lucide-react";
import { memo, useState } from "react";
import { cn } from "~/lib/utils";
import { InlineButton } from "../../ui/button";
import {
  buildApprovalDigest,
  describeGroup,
  planTurnSafeEditApprovals,
  SAFE_EDIT_BATCH_DECISION,
  type ApprovalActorRole,
  type ApprovalDigestEntry,
  type ApprovalGroup,
  type ApprovalRiskLevel,
} from "./approvalDigest";

interface RespondProps {
  readonly respondingRequestIds?: ReadonlyArray<string> | undefined;
  readonly canOperateThread?: boolean | undefined;
  readonly onRespondToApproval?:
    | ((
        requestId: RuntimeRequestId,
        decision: ProviderApprovalDecision,
      ) => Promise<unknown> | void)
    | undefined;
}

export interface ApprovalDigestCountsProps {
  readonly entries: ReadonlyArray<ApprovalDigestEntry>;
  readonly currentTurnId: string | null;
  readonly approvalsTotal?: number | undefined;
  readonly className?: string;
}

/** Drop-in for the composer/status strip: "N approvals this turn · M total". */
export const ApprovalDigestCounts = memo(function ApprovalDigestCounts({
  entries,
  currentTurnId,
  approvalsTotal,
  className,
}: ApprovalDigestCountsProps) {
  const gt = useGT();
  const digest = buildApprovalDigest({ entries, currentTurnId, actorRole: "agent" });
  return (
    <span
      aria-live="polite"
      className={cn("inline-flex items-center gap-1.5 text-xs", className)}
      data-approval-digest="counts"
    >
      <span>{gt`${{ count: digest.approvalsThisTurn }} approvals this turn`}</span>
      <span aria-hidden="true">·</span>
      <span>{gt`${{ count: approvalsTotal ?? digest.approvalsTotal }} total`}</span>
    </span>
  );
});

export interface ApprovalDigestCardProps extends RespondProps {
  readonly entries: ReadonlyArray<ApprovalDigestEntry>;
  readonly currentTurnId: string | null;
  /** Fail closed: pass "human" only from a real user-controlled surface. */
  readonly actorRole?: ApprovalActorRole;
  readonly approvalsTotal?: number;
  readonly className?: string;
}

/**
 * One card per approval class in the active turn. Expanding a card is the only way to see items;
 * the batch action always goes through the same per-request responder with a one-shot decision.
 */
export const ApprovalDigestCard = memo(function ApprovalDigestCard({
  entries,
  currentTurnId,
  actorRole = "agent",
  approvalsTotal,
  respondingRequestIds = [],
  canOperateThread = false,
  className,
  onRespondToApproval,
}: ApprovalDigestCardProps) {
  const gt = useGT();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set<string>());
  const digest = buildApprovalDigest({ entries, currentTurnId, actorRole });
  const plan = planTurnSafeEditApprovals({ entries, currentTurnId, actorRole });
  const actionable = plan.eligibleRequestIds.filter((id) => !respondingRequestIds.includes(id));
  const batchDisabled =
    !canOperateThread || !onRespondToApproval || !plan.allowed || actionable.length === 0;

  const toggle = (key: string) => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const approveSafeEdits = () => {
    if (batchDisabled) return;
    for (const id of actionable) {
      void onRespondToApproval?.(id as RuntimeRequestId, SAFE_EDIT_BATCH_DECISION);
    }
  };

  return (
    <section
      aria-label={gt`Approval digest`}
      className={cn("flex min-w-0 flex-col gap-2 text-xs", className)}
      data-approval-digest="card"
    >
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <ApprovalDigestCounts
          entries={entries}
          currentTurnId={currentTurnId}
          approvalsTotal={approvalsTotal}
        />
        <InlineButton
          disabled={batchDisabled}
          onClick={approveSafeEdits}
          tone={actionable.length > 0 && plan.allowed ? "default" : "muted"}
        >
          <ShieldCheckIcon aria-hidden="true" className="size-3 shrink-0" />
          {gt`Approve ${{ count: actionable.length }} safe edits for this turn`}
        </InlineButton>
      </header>
      <p className="text-muted-foreground">
        {plan.allowed ? (
          <T>One-time approvals only. This grants no session-wide permission and skips no prompt.</T>
        ) : (
          <>{plan.reason}</>
        )}
      </p>
      {digest.currentTurnGroups.length === 0 ? (
        <p className="text-muted-foreground">
          <T>No approvals in this turn.</T>
        </p>
      ) : (
        digest.currentTurnGroups.map((group) => (
          <ApprovalGroupCard
            key={group.key}
            group={group}
            expanded={expanded.has(group.key)}
            onToggle={() => toggle(group.key)}
            actorRole={actorRole}
            respondingRequestIds={respondingRequestIds}
            canOperateThread={canOperateThread}
            onRespondToApproval={onRespondToApproval}
          />
        ))
      )}
      {digest.otherTurnCount > 0 ? (
        <p className="text-muted-foreground">
          {gt`${{ count: digest.otherTurnCount }} approvals from earlier turns are not included here.`}
        </p>
      ) : null}
    </section>
  );
});

const RISK_CLASS: Readonly<Record<ApprovalRiskLevel, string>> = {
  low: "text-success-foreground",
  review: "text-warning-foreground",
  high: "text-destructive",
};

function RiskChip({ level }: { level: ApprovalRiskLevel }) {
  const gt = useGT();
  const label = level === "high" ? gt`High` : level === "review" ? gt`Review` : gt`Low`;
  return (
    <span
      className={cn("inline-flex items-center gap-1 font-medium", RISK_CLASS[level])}
      data-approval-risk={level}
    >
      {level === "high" ? <TriangleAlertIcon aria-hidden="true" className="size-3 shrink-0" /> : null}
      {label}
    </span>
  );
}

function ApprovalGroupCard({
  group,
  expanded,
  onToggle,
  actorRole,
  respondingRequestIds = [],
  canOperateThread,
  onRespondToApproval,
}: {
  group: ApprovalGroup;
  expanded: boolean;
  onToggle: () => void;
  actorRole: ApprovalActorRole;
} & RespondProps) {
  const gt = useGT();
  const isPushHooks = group.key === "push-hooks";
  return (
    <div className="min-w-0 rounded-md border border-border" data-approval-group={group.key}>
      <button
        aria-expanded={expanded}
        className="flex w-full min-w-0 cursor-pointer items-center gap-2 px-2 py-1.5 text-start"
        onClick={onToggle}
        type="button"
      >
        <ChevronDownIcon
          aria-hidden="true"
          className={cn("size-3 shrink-0 transition-transform", expanded && "rotate-180")}
        />
        <span className="min-w-0 flex-1 truncate">{describeGroup(group)}</span>
        <RiskChip level={group.maxRisk} />
      </button>
      {isPushHooks ? (
        <p className="px-2 pb-1 text-warning-foreground">
          <T>Push hook prompts must be answered one at a time.</T>
        </p>
      ) : null}
      {expanded ? (
        <ul className="flex min-w-0 flex-col gap-2 border-t border-border px-2 py-2">
          {group.items.map((item) => {
            const approval = item.entry.approval;
            const id = approval.requestId;
            const isResponding = respondingRequestIds.includes(id);
            const live = approval.responseCapability === "live";
            const canRespond =
              actorRole === "human" && live && canOperateThread && Boolean(onRespondToApproval);
            const respond = (decision: ProviderApprovalDecision) => {
              if (canRespond && !isResponding) {
                void onRespondToApproval?.(id as RuntimeRequestId, decision);
              }
            };
            return (
              <li className="flex min-w-0 flex-col gap-1" key={id}>
                <div className="flex min-w-0 items-center gap-2">
                  <RiskChip level={item.risk.level} />
                  <span className="min-w-0 text-muted-foreground wrap-anywhere">
                    {item.risk.signals.join(" · ")}
                  </span>
                </div>
                {approval.detail ? (
                  <code className="block max-h-32 min-w-0 overflow-auto whitespace-pre-wrap font-mono text-foreground wrap-anywhere">
                    {approval.detail}
                  </code>
                ) : null}
                {approval.reason ? (
                  <span className="text-muted-foreground wrap-anywhere">{approval.reason}</span>
                ) : null}
                {item.exclusionReason ? (
                  <span className="text-muted-foreground">
                    {gt`Not in the safe-edit batch: ${{ reason: item.exclusionReason }}`}
                  </span>
                ) : null}
                {canRespond ? (
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <InlineButton disabled={isResponding} onClick={() => respond("accept")}>
                      <T>Approve</T>
                    </InlineButton>
                    <InlineButton
                      disabled={isResponding}
                      onClick={() => respond("decline")}
                      tone="muted"
                    >
                      <T>Decline</T>
                    </InlineButton>
                  </div>
                ) : live ? null : (
                  <span className="text-warning-foreground">
                    <T>Provider process is gone. Interrupt or restart the run to respond.</T>
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}
