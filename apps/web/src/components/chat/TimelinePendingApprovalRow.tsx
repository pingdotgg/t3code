import {
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_LABEL,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@t3tools/client-runtime/state/thread-requests";
import { msg, useMessages, type Msg } from "gt-react";
import { ShieldIcon } from "lucide-react";
import { memo, use } from "react";
import { type PendingApproval } from "../../session-logic";
import { Badge } from "../ui/badge";
import { InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ApprovalText } from "./ApprovalText";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";
import { TimelineRowCtx } from "./timelineRowContext";
import { useUiTranslation } from "../../hooks/useUiTranslation";

const APPROVAL_PRESENTATION = {
  command: {
    label: msg("Command approval"),
    detailLabel: msg({ context: "noun, shell command awaiting approval" })`Command`,
    badge: msg({ context: "approval action type badge" })`Shell`,
    badgeVariant: "warning" as const,
  },
  "file-change": {
    label: msg("File change approval"),
    detailLabel: msg("File change"),
    badge: msg({ context: "approval action type badge" })`Edit`,
    badgeVariant: "info" as const,
  },
  "file-read": {
    label: msg("File read approval"),
    detailLabel: msg("File to read"),
    badge: msg({ context: "approval action type badge" })`Read`,
    badgeVariant: "secondary" as const,
  },
  permission: {
    label: msg("App permission approval"),
    detailLabel: msg("Permission request"),
    badge: msg({ context: "approval action type badge" })`Permission`,
    badgeVariant: "warning" as const,
  },
  "mcp-elicitation": {
    label: msg("App access approval"),
    detailLabel: msg("App access request"),
    badge: msg({ context: "approval action type badge" })`App`,
    badgeVariant: "secondary" as const,
  },
} satisfies Record<
  PendingApproval["requestKind"],
  {
    label: string;
    detailLabel: string | Msg;
    badge: string | Msg;
    badgeVariant: "warning" | "info" | "secondary";
  }
>;

const PUSH_HOOKS_BADGE = msg({ context: "approval action type badge" })`Git`;

function trimWorkspacePaths(
  detail: string,
  workspaceRoot: string | undefined,
): { display: string; trimmed: boolean } {
  if (!workspaceRoot || !detail) return { display: detail, trimmed: false };
  const trimmedRoot = workspaceRoot.replace(/[\\/]+$/, "");
  if (!trimmedRoot) return { display: detail, trimmed: false };
  const escapedRoot = trimmedRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(^|[\\s"'=:(,\\[])${escapedRoot}[\\\\/]`, "g");
  const display = detail.replace(pattern, "$1");
  if (display !== detail) return { display, trimmed: true };
  const posixRoot = trimmedRoot.replaceAll("\\", "/");
  if (posixRoot !== trimmedRoot) {
    const escapedPosix = posixRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const posixPattern = new RegExp(`(^|[\\s"'=:(,\\[])${escapedPosix}/`, "g");
    const posixDisplay = detail.replace(posixPattern, "$1");
    if (posixDisplay !== detail) return { display: posixDisplay, trimmed: true };
  }
  return { display: detail, trimmed: false };
}

/** A pending approval as one card: what is asked, the request itself, then the answers. */
export const TimelinePendingApprovalRow = memo(function TimelinePendingApprovalRow({
  approval,
}: {
  approval: PendingApproval;
}) {
  const t = useUiTranslation();
  const {
    respondingRequestIds,
    canOperateThread,
    onRespondToApproval,
    activeThreadEnvironmentId,
    workspaceRoot,
  } = use(TimelineRowCtx);
  const m = useMessages();
  const presentation = APPROVAL_PRESENTATION[approval.requestKind];
  // T3 Code's own question reads as the app asking: a plain sentence, then what it names.
  const { pushHooks } = approval;
  const label = pushHooks ? PUSH_HOOKS_APPROVAL_LABEL : presentation.label;
  const badgeLabel = pushHooks ? PUSH_HOOKS_BADGE : presentation.badge;
  const badgeVariant = pushHooks ? "warning" : presentation.badgeVariant;
  const canRespond = approval.responseCapability === "live";
  const rawDetail = approval.detail ?? "";
  const formattedDetail = trimWorkspacePaths(rawDetail, workspaceRoot);
  const detailBox = (
    <div className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-background px-2.5 py-2">
      {pushHooks ? (
        <>
          <span className="block min-w-0 text-foreground select-text! wrap-anywhere">
            {m(PUSH_HOOKS_APPROVAL_QUESTION)}
          </span>
          <PushHooksApprovalDetails pushHooks={pushHooks} />
        </>
      ) : (
        <ApprovalText
          text={formattedDetail.display || m(presentation.label)}
          label={m(presentation.detailLabel)}
          {...(approval.requestKind === "command"
            ? {}
            : { className: "font-sans text-muted-foreground" })}
        />
      )}
    </div>
  );
  return (
    <div
      role="group"
      aria-label={m(label)}
      data-v2-item-type="approval_request"
      className="my-1.5 flex min-w-0 flex-col gap-2.5 rounded-xl border border-border/60 bg-card p-3 text-xs"
    >
      <div className="flex min-w-0 flex-wrap items-start gap-x-2 gap-y-1">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <ShieldIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-warning" />
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className="min-w-0 text-sm font-medium text-foreground wrap-anywhere">
              {m(label)}
            </span>
            <Badge variant={badgeVariant} size="sm">
              {m(badgeLabel)}
            </Badge>
            {approval.appName ? (
              <span className="min-w-0 truncate text-muted-foreground">{approval.appName}</span>
            ) : null}
          </div>
        </div>
        {approval.fullAccessOverride ? (
          <span className="ms-auto">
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
          </span>
        ) : null}
      </div>
      {!pushHooks && formattedDetail.trimmed ? (
        <SharedTooltipTrigger
          render={detailBox}
          label={
            <span data-privacy="project" className="font-mono break-all">
              {rawDetail}
            </span>
          }
          side="top"
          className="max-w-[min(28rem,calc(100vw-2rem))] whitespace-normal"
        />
      ) : (
        detailBox
      )}
      {approval.reason ? (
        <p className="text-muted-foreground select-text wrap-anywhere">{approval.reason}</p>
      ) : null}
      {canRespond ? (
        onRespondToApproval ? (
          <div className="flex min-w-0 flex-wrap items-center justify-end gap-2">
            <ComposerPendingApprovalActions
              environmentId={activeThreadEnvironmentId}
              requestId={approval.requestId}
              disabled={!canOperateThread}
              isResponding={respondingRequestIds.includes(approval.requestId)}
              canRespond={canRespond}
              options={approval.options}
              onRespondToApproval={onRespondToApproval}
            />
          </div>
        ) : null
      ) : (
        <p className="text-warning-foreground">
          {t("Provider process is gone. Interrupt or restart the run to respond.")}
        </p>
      )}
    </div>
  );
});
