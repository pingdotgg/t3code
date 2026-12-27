import { Confirmation } from "../ui/confirmation";
import { ItemTitle, ItemContent, ItemActions, ItemDescription } from "../ui/item";
import { textDirection } from "~/textDirection";
import { SECURITY_SURFACE_PROPS } from "../ui/SecuritySurface";
import {
  FULL_ACCESS_OVERRIDE_QUESTION,
  fullAccessOverrideExplanation,
  PUSH_HOOKS_APPROVAL_LABEL,
  PUSH_HOOKS_APPROVAL_QUESTION,
} from "@t3tools/client-runtime/state/thread-requests";
import { msg, T, Var, useMessages, type Msg } from "gt-react";
import { memo, use } from "react";
import { type PendingApproval } from "../../session-logic";
import { InlineButton } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { ApprovalText } from "./ApprovalText";
import { ComposerPendingApprovalActions } from "./ComposerPendingApprovalActions";
import { PushHooksApprovalDetails } from "./PushHooksApprovalDetails";
import { TimelineRowCtx } from "./timelineRowContext";

const APPROVAL_PRESENTATION = {
  command: {
    label: msg("Command approval"),
    detailLabel: msg({ context: "noun, shell command awaiting approval" })`Command`,
  },
  "file-change": { label: msg("File change approval"), detailLabel: msg("File change") },
  "file-read": { label: msg("File read approval"), detailLabel: msg("File to read") },
  permission: { label: msg("App permission approval"), detailLabel: msg("Permission request") },
  "mcp-elicitation": { label: msg("App access approval"), detailLabel: msg("App access request") },
} satisfies Record<PendingApproval["requestKind"], { label: string; detailLabel: string | Msg }>;

/** A pending approval as one card: what is asked, the request itself, then the answers. */
export const TimelinePendingApprovalRow = memo(function TimelinePendingApprovalRow({
  approval,
}: {
  approval: PendingApproval;
}) {
  const { respondingRequestIds, canOperateThread, onRespondToApproval, activeThreadEnvironmentId } =
    use(TimelineRowCtx);
  const m = useMessages();
  const presentation = APPROVAL_PRESENTATION[approval.requestKind];
  // T3 Code's own question reads as the app asking: a plain sentence, then what it names.
  const { pushHooks } = approval;
  const label = pushHooks ? PUSH_HOOKS_APPROVAL_LABEL : presentation.label;
  const inlineCommand =
    approval.requestKind === "command" &&
    approval.detail &&
    !pushHooks &&
    approval.detail.length <= 120 &&
    !approval.detail.includes("\n")
      ? approval.detail
      : null;
  const canRespond = approval.responseCapability === "live";
  return (
    <Confirmation
      command={approval.requestKind === "command"}
      role="group"
      aria-label={m(label)}
      data-v2-item-type="approval_request"
      className="my-1.5"
    >
      <ItemContent>
        <ItemTitle>
          <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="min-w-0 wrap-anywhere">
              {inlineCommand ? (
                <T>
                  Run{" "}
                  <Var>
                    <bdi dir="ltr">
                      <ApprovalText
                        text={inlineCommand}
                        label={m(presentation.detailLabel)}
                        className="inline font-sans! text-sm leading-snug"
                      />
                    </bdi>
                  </Var>
                  ?
                </T>
              ) : !approval.detail && !pushHooks ? (
                <ApprovalText
                  text={m(label)}
                  label={m(presentation.detailLabel)}
                  className="inline font-sans! text-sm leading-snug"
                />
              ) : (
                m(label)
              )}
            </span>
            {approval.appName ? (
              <bdi className="min-w-0 truncate text-xs font-normal text-muted-foreground">
                {approval.appName}
              </bdi>
            ) : null}
          </div>
          {approval.fullAccessOverride ? (
            <span className="ms-auto">
              <Popover>
                <PopoverTrigger openOnHover render={<InlineButton tone="muted" />}>
                  {m(FULL_ACCESS_OVERRIDE_QUESTION)}
                </PopoverTrigger>
                <PopoverPopup
                  {...SECURITY_SURFACE_PROPS}
                  data-confirmation=""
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
        </ItemTitle>
        {pushHooks ? (
          <>
            <span className="block min-w-0 text-foreground select-text! wrap-anywhere">
              {m(PUSH_HOOKS_APPROVAL_QUESTION)}
            </span>
            <PushHooksApprovalDetails pushHooks={pushHooks} />
          </>
        ) : inlineCommand || !approval.detail ? null : (
          <ApprovalText
            text={approval.detail}
            label={m(presentation.detailLabel)}
            {...(approval.requestKind === "command"
              ? {}
              : { className: "font-sans text-muted-foreground" })}
          />
        )}
        {approval.reason ? (
          <ItemDescription dir={textDirection(approval.reason)}>{approval.reason}</ItemDescription>
        ) : null}
      </ItemContent>
      {canRespond ? (
        onRespondToApproval ? (
          <ItemActions>
            <ComposerPendingApprovalActions
              environmentId={activeThreadEnvironmentId}
              requestId={approval.requestId}
              disabled={!canOperateThread}
              isResponding={respondingRequestIds.includes(approval.requestId)}
              canRespond={canRespond}
              options={approval.options}
              onRespondToApproval={onRespondToApproval}
            />
          </ItemActions>
        ) : null
      ) : (
        <p className="w-full text-warning-foreground">
          <T>Provider process is gone. Interrupt or restart the run to respond.</T>
        </p>
      )}
    </Confirmation>
  );
});
