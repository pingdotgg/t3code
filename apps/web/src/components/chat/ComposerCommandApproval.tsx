import { type ProviderApprovalDecision, type RuntimeRequestId } from "@t3tools/contracts";
import { msg, T, useMessages } from "gt-react";
import { ShieldIcon } from "lucide-react";
import { use } from "react";
import type { PendingApproval } from "../../session-logic";
import { ApprovalText } from "./ApprovalText";
import { BackgroundThreadContext, HiddenThreadContext } from "./backgroundThread";
import { ComposerBanner } from "./ComposerBanner";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";

export function ComposerCommandApproval({
  approvals,
  heldRequestIds,
  respondingRequestIds,
  canOperateThread,
  onRespondToApproval,
}: {
  approvals: ReadonlyArray<PendingApproval>;
  heldRequestIds: ReadonlySet<string>;
  respondingRequestIds: ReadonlyArray<RuntimeRequestId>;
  canOperateThread: boolean;
  onRespondToApproval: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
}) {
  const m = useMessages();
  const background = use(BackgroundThreadContext);
  const hidden = use(HiddenThreadContext);
  if (background || hidden) return null;
  const approval = approvals.find(
    (request) =>
      request.requestKind === "command" &&
      request.responseCapability === "live" &&
      !heldRequestIds.has(request.requestId),
  );
  if (!approval) return null;

  const title = m(msg("Command approval"));
  return (
    <ComposerBanner.Attachment>
      <ComposerBanner.Root
        key={approval.requestId}
        role="group"
        aria-label={title}
        data-composer-command-approval=""
        variant="warning"
        interactive
      >
        <ComposerBanner.Row layout="approval" className="px-3 py-2.5">
          <ComposerBanner.Icon>
            <ShieldIcon />
          </ComposerBanner.Icon>
          <ComposerBanner.Content className="flex-col items-stretch">
            <span className="font-medium text-foreground">{title}</span>
            <span className="text-xs text-warning">
              <T>Waiting for approval</T>
            </span>
            {approval.detail ? (
              <ApprovalText
                text={approval.detail}
                label={m(msg("Command", { $context: "noun, shell command awaiting approval" }))}
              />
            ) : null}
            {approval.reason ? (
              <span className="text-xs text-muted-foreground select-text wrap-anywhere">
                {approval.reason}
              </span>
            ) : null}
          </ComposerBanner.Content>
          <ComposerBanner.Actions>
            <ComposerPendingApprovalActions
              presentation="inline"
              requestId={approval.requestId}
              disabled={!canOperateThread}
              isResponding={respondingRequestIds.includes(approval.requestId)}
              canRespond
              options={approval.options}
              onRespondToApproval={onRespondToApproval}
            />
          </ComposerBanner.Actions>
        </ComposerBanner.Row>
      </ComposerBanner.Root>
    </ComposerBanner.Attachment>
  );
}
