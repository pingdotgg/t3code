import {
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_LABEL,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@t3tools/client-runtime/state/thread-requests";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";
import { ShieldAlertIcon, ShieldIcon } from "~/lib/appIcons";
import { memo, use } from "react";
import { cn } from "~/lib/utils";
import { type PendingApproval } from "../../session-logic";
import { Badge } from "../ui/badge";
import { InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ApprovalText } from "./ApprovalText";
import {
  ComposerPendingApprovalActions,
  resolveApprovalRisk,
} from "./ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";
import { ToolActivityIconView, type WorkEntryIconName } from "./TimelineToolActivityIcon";
import { TimelineRowCtx } from "./timelineRowContext";
import { WorkLogRow } from "./WorkLog";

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

export const TimelinePendingApprovalRow = memo(function TimelinePendingApprovalRow({
  approval,
}: {
  approval: PendingApproval;
}) {
  const { respondingRequestIds, canOperateThread, onRespondToApproval } = use(TimelineRowCtx);
  const gt = useGT();
  const m = useMessages();
  const presentation = APPROVAL_PRESENTATION[approval.requestKind];
  // T3 Code's own question reads as the app asking: a plain sentence, then what it names.
  const { pushHooks } = approval;
  const label = pushHooks ? PUSH_HOOKS_APPROVAL_LABEL : presentation.label;
  const canRespond = approval.responseCapability === "live";
  const risk = resolveApprovalRisk(approval);
  const hasOptionWarning = approval.options?.some((option) => Boolean(option.warning)) ?? false;

  return (
    <WorkLogRow
      role="group"
      aria-label={m(label)}
      data-v2-item-type="approval_request"
      wrapLabel
      icon={
        <ToolActivityIconView
          icon={undefined}
          fallbackName={pushHooks ? "terminal" : presentation.icon}
          className={cn(
            "block size-4 shrink-0 stroke-2",
            risk === "high"
              ? hasOptionWarning
                ? "text-error-foreground"
                : "text-warning-foreground"
              : "text-icon-muted",
          )}
          muted={risk === "low"}
        />
      }
      label={
        <div
          data-slot="approval-card"
          data-risk={risk}
          className={cn(
            "my-1 flex min-w-0 flex-col gap-2.5 rounded-xl border p-3 text-xs shadow-card",
            risk === "high"
              ? hasOptionWarning
                ? "border-error/35 bg-error-surface/35"
                : "border-warning/35 bg-warning-surface/40"
              : "border-border/80 bg-card/85",
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-foreground">{m(label)}</span>
            <div className="flex items-center gap-1.5">
              {risk === "high" ? (
                <Badge size="sm" variant={hasOptionWarning ? "error" : "warning"}>
                  <ShieldAlertIcon aria-hidden className="size-3 shrink-0" />
                  {gt`Elevated risk`}
                </Badge>
              ) : null}
              {canRespond ? (
                <Badge size="sm" variant="warning">
                  <ShieldIcon aria-hidden className="size-3 shrink-0" />
                  <T>Waiting for approval</T>
                </Badge>
              ) : null}
            </div>
          </div>

          {approval.appName ? (
            <dl className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
              <div className="flex items-baseline gap-1.5">
                <dt className="text-muted-foreground">{gt`App`}</dt>
                <dd className="font-medium text-foreground wrap-anywhere">{approval.appName}</dd>
              </div>
            </dl>
          ) : null}

          <div className="rounded-lg border border-track/70 bg-muted/45 px-2.5 py-2">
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
          </div>

          {approval.reason ? (
            <p className="text-xs leading-relaxed text-muted-foreground select-text! wrap-anywhere">
              {approval.reason}
            </p>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-track/70 pt-2.5">
            {canRespond ? (
              <div className="flex flex-wrap items-center gap-2">
                {onRespondToApproval ? (
                  <ComposerPendingApprovalActions
                    requestId={approval.requestId}
                    disabled={!canOperateThread}
                    isResponding={respondingRequestIds.includes(approval.requestId)}
                    canRespond={canRespond}
                    risk={risk}
                    options={approval.options}
                    onRespondToApproval={onRespondToApproval}
                  />
                ) : null}
              </div>
            ) : (
              <span className="text-warning-foreground">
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
        </div>
      }
    />
  );
});
