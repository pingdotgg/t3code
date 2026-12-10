import { useAtomValue } from "@effect/atom-react";
import {
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_LABEL,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@t3tools/client-runtime/state/thread-requests";
import type { WorkEntryIconName } from "@t3tools/client-runtime/work-log/entry-icon";
import {
  type EnvironmentId,
  type ProviderApprovalDecision,
  type RuntimeRequestId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { msg, T, useMessages, type Msg } from "gt-react";
import { ShieldCheckIcon, ShieldIcon } from "lucide-react";
import { type PendingApproval } from "../../session-logic";
import { childThreadApprovalsAtom } from "../../state/threads";
import { InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ApprovalText } from "./ApprovalText";
import { ChildApproval } from "./ChildThreadApprovals";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";
import { ToolActivityIconView } from "./TimelineToolActivityIcon";

const APPROVAL_PRESENTATION = {
  command: {
    icon: "terminal",
    label: msg("Command approval"),
    detailLabel: msg({ context: "noun, shell command awaiting approval" })`Command`,
  },
  "file-change": {
    icon: "square-pen",
    label: msg("File change approval"),
    detailLabel: msg("File change"),
  },
  "file-read": { icon: "eye", label: msg("File read approval"), detailLabel: msg("File to read") },
  permission: {
    icon: "wrench",
    label: msg("App permission approval"),
    detailLabel: msg("Permission request"),
  },
  "mcp-elicitation": {
    icon: "hammer",
    label: msg("App access approval"),
    detailLabel: msg("App access request"),
  },
} satisfies Record<
  PendingApproval["requestKind"],
  { icon: WorkEntryIconName; label: string; detailLabel: string | Msg }
>;

function ThreadApprovalCard({
  environmentId,
  approval,
  canOperateThread,
  isResponding,
  onRespondToApproval,
}: {
  readonly environmentId: EnvironmentId;
  readonly approval: PendingApproval;
  readonly canOperateThread: boolean;
  readonly isResponding: boolean;
  readonly onRespondToApproval: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
}) {
  const m = useMessages();
  const presentation = APPROVAL_PRESENTATION[approval.requestKind];
  const { pushHooks } = approval;
  const label = pushHooks ? PUSH_HOOKS_APPROVAL_LABEL : presentation.label;
  const canRespond = approval.responseCapability === "live";

  return (
    <section
      aria-label={m(label)}
      className="rounded-lg border border-border bg-background p-3 text-xs"
    >
      <div className="mb-2 flex items-center gap-1.5 font-medium text-foreground">
        <ToolActivityIconView
          icon={undefined}
          fallbackName={pushHooks ? "terminal" : presentation.icon}
          className="block size-3.5 shrink-0 stroke-2 text-icon-muted"
          muted
        />
        <span>{m(label)}</span>
      </div>
      {pushHooks ? (
        <div className="flex flex-col gap-1.5">
          <span className="block min-w-0 text-foreground select-text! wrap-anywhere">
            {m(PUSH_HOOKS_APPROVAL_QUESTION)}
          </span>
          <PushHooksApprovalDetails pushHooks={pushHooks} />
        </div>
      ) : (
        <ApprovalText
          text={approval.detail || m(presentation.label)}
          label={m(presentation.detailLabel)}
        />
      )}
      {approval.appName ? (
        <p className="mt-1.5 text-muted-foreground wrap-anywhere">{approval.appName}</p>
      ) : null}
      {approval.reason ? (
        <p className="mt-1.5 text-muted-foreground select-text wrap-anywhere">{approval.reason}</p>
      ) : null}
      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        {canRespond ? (
          <ComposerPendingApprovalActions
            environmentId={environmentId}
            requestId={approval.requestId}
            disabled={!canOperateThread}
            isResponding={isResponding}
            canRespond={canRespond}
            options={approval.options}
            onRespondToApproval={onRespondToApproval}
          />
        ) : (
          <span className="text-warning">
            <T>Provider process is gone. Interrupt or restart the run to respond.</T>
          </span>
        )}
        {approval.fullAccessOverride ? (
          <Popover>
            <PopoverTrigger openOnHover render={<InlineButton tone="muted" />}>
              {m(FULL_ACCESS_OVERRIDE_QUESTION)}
            </PopoverTrigger>
            <PopoverPopup
              aria-label={m(FULL_ACCESS_OVERRIDE_QUESTION)}
              tooltipStyle
              side="top"
              className="max-w-[min(22rem,calc(100vw-2rem))] whitespace-normal"
            >
              {fullAccessOverrideExplanation(approval.fullAccessOverride, m)}
            </PopoverPopup>
          </Popover>
        ) : null}
      </div>
    </section>
  );
}

export interface ThreadApprovalsPanelProps {
  readonly threadRef: ScopedThreadRef;
  readonly pendingApprovals: ReadonlyArray<PendingApproval>;
  readonly respondingRequestIds: ReadonlyArray<RuntimeRequestId>;
  readonly canOperateThread: boolean;
  readonly threadError?: string | null | undefined;
  readonly onRespondToApproval: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
}

export function ThreadApprovalsPanel({
  threadRef,
  pendingApprovals,
  respondingRequestIds,
  canOperateThread,
  threadError,
  onRespondToApproval,
}: ThreadApprovalsPanelProps) {
  const childApprovals = useAtomValue(childThreadApprovalsAtom(threadRef));
  const totalCount = pendingApprovals.length + childApprovals.length;

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex items-center justify-between gap-2 border-b border-border/70 px-3.5 py-2.5">
        <h2 className="flex items-center gap-2 text-xs font-medium text-foreground">
          <ShieldIcon aria-hidden className="size-3.5 shrink-0 text-warning" />
          <T>Needs approval</T>
          {totalCount > 0 ? (
            <span className="rounded-full bg-warning-surface px-1.5 py-0.5 text-2xs font-medium text-warning-foreground">
              {totalCount}
            </span>
          ) : null}
        </h2>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto p-3">
        {threadError ? (
          <p
            role="alert"
            className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-2 text-xs text-destructive"
          >
            {threadError}
          </p>
        ) : null}
        {totalCount === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 py-10 text-center text-xs text-muted-foreground">
            <ShieldCheckIcon aria-hidden className="size-5 text-icon-muted" />
            <p>
              <T>No pending approvals for this thread.</T>
            </p>
          </div>
        ) : (
          <>
            {pendingApprovals.map((approval) => (
              <ThreadApprovalCard
                key={approval.requestId}
                environmentId={threadRef.environmentId}
                approval={approval}
                canOperateThread={canOperateThread}
                isResponding={respondingRequestIds.includes(approval.requestId)}
                onRespondToApproval={onRespondToApproval}
              />
            ))}
            {childApprovals.map((entry) => (
              <ChildApproval
                key={`${entry.thread.environmentId}:${entry.thread.threadId}:${entry.approval.requestId}`}
                entry={entry}
              />
            ))}
          </>
        )}
      </div>
    </div>
  );
}
