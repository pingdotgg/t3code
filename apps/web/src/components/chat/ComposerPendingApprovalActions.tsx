import {
  type ProviderApprovalDecision,
  type ProviderApprovalOption,
  type RuntimeRequestId,
} from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { memo, useState } from "react";
import { EllipsisIcon, TriangleAlertIcon } from "~/lib/appIcons";
import { cn } from "~/lib/utils";
import type { PendingApproval } from "../../session-logic";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { composerFloatingLayerProps } from "./composerEventScope";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { Unresolved } from "~/i18n/messages";

export type ApprovalRisk = "low" | "high";

export function resolveApprovalRisk(
  approval: Pick<PendingApproval, "pushHooks" | "fullAccessOverride" | "options">,
): ApprovalRisk {
  if (
    approval.pushHooks !== undefined ||
    approval.fullAccessOverride !== undefined ||
    approval.options?.some((option) => Boolean(option.warning))
  ) {
    return "high";
  }
  return "low";
}

interface ComposerPendingApprovalActionsProps {
  requestId: RuntimeRequestId;
  isResponding: boolean;
  canRespond: boolean;
  disabled?: boolean;
  risk?: "low" | "high";
  options?: ReadonlyArray<ProviderApprovalOption> | undefined;
  onRespondToApproval: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
}

const DEFAULT_APPROVAL_OPTIONS = [
  {
    decision: "cancel",
    label: msg({ context: "verb, response to an approval request" })`Cancel`,
  },
  {
    decision: "decline",
    label: msg({ context: "verb, response to an approval request" })`Decline`,
  },
  { decision: "acceptForSession", label: msg("Always allow this session") },
  {
    decision: "accept",
    label: msg({ context: "verb, response to an approval request" })`Approve`,
  },
] satisfies ReadonlyArray<Unresolved<ProviderApprovalOption>>;

function isSucceededApprovalResult(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    "_tag" in result &&
    (result as { readonly _tag?: unknown })._tag === "Success"
  );
}

function ApprovalReceiptMark({ positive }: { readonly positive: boolean }) {
  return (
    <svg
      aria-hidden="true"
      className="size-3.5 shrink-0"
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth={2.2}
      viewBox="0 0 16 16"
    >
      {positive ? (
        <path
          className="animate-check-draw motion-reduce:animate-none"
          d="M3.5 8.5L6.5 11.5L12.5 4.8"
          strokeDasharray={12}
        />
      ) : (
        <>
          <path
            className="animate-check-draw motion-reduce:animate-none"
            d="M4.5 4.5L11.5 11.5"
            strokeDasharray={12}
          />
          <path
            className="animate-check-draw motion-reduce:animate-none"
            d="M11.5 4.5L4.5 11.5"
            strokeDasharray={12}
          />
        </>
      )}
    </svg>
  );
}

export const ComposerPendingApprovalActions = memo(function ComposerPendingApprovalActions({
  requestId,
  isResponding,
  canRespond,
  disabled = false,
  risk = "low",
  options: providerOptions,
  onRespondToApproval,
}: ComposerPendingApprovalActionsProps) {
  const gt = useGT();
  const m = useMessages();
  const [submitted, setSubmitted] = useState<{
    readonly requestId: RuntimeRequestId;
    readonly decision: ProviderApprovalDecision;
    readonly settled: boolean;
    readonly succeeded: boolean;
  } | null>(null);
  // Provider options carry server-authored labels; only the built-in defaults are translated.
  const options: ReadonlyArray<ProviderApprovalOption> =
    providerOptions ??
    DEFAULT_APPROVAL_OPTIONS.map((option) => ({ ...option, label: m(option.label) }));
  const primaryOptions = options.filter(
    (option) =>
      option.decision === "decline" ||
      option.decision === "acceptForSession" ||
      option.decision === "accept",
  );
  const moreOptions = options.filter(
    (option) =>
      option.decision !== "decline" &&
      option.decision !== "acceptForSession" &&
      option.decision !== "accept",
  );

  // Show the receipt while the response is in flight or after an explicit Success result;
  // if the row remains mounted after an unconfirmed/failed void call, restore the actions.
  const activeReceipt =
    submitted?.requestId === requestId &&
    (!submitted.settled || submitted.succeeded || isResponding)
      ? submitted
      : null;

  const submitDecision = (decision: ProviderApprovalDecision) => {
    if (disabled || isResponding || !canRespond) return;
    setSubmitted({ requestId, decision, settled: false, succeeded: false });
    void onRespondToApproval(requestId, decision).then(
      (result) => {
        const succeeded = isSucceededApprovalResult(result);
        setSubmitted((current) => {
          if (current?.requestId !== requestId) return current;
          if (!succeeded && result !== undefined) return null;
          return { ...current, settled: true, succeeded };
        });
      },
      () => {
        setSubmitted((current) => (current?.requestId === requestId ? null : current));
      },
    );
  };

  if (activeReceipt !== null) {
    const confirmed = activeReceipt.settled && activeReceipt.succeeded;
    const positive =
      confirmed &&
      (activeReceipt.decision === "accept" || activeReceipt.decision === "acceptForSession");
    const receiptLabel = !confirmed
      ? gt`Submitting…`
      : activeReceipt.decision === "accept"
        ? gt`Approved`
        : activeReceipt.decision === "acceptForSession"
          ? gt`Allowed for this session`
          : activeReceipt.decision === "decline"
            ? gt`Declined`
            : gt`Canceled`;
    return (
      <span
        ref={(element) => {
          element?.focus({ preventScroll: true });
        }}
        role="status"
        tabIndex={-1}
        data-slot="approval-receipt"
        className={cn(
          "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          positive
            ? "bg-success-surface text-success-foreground"
            : "bg-muted text-muted-foreground",
        )}
      >
        {confirmed ? <ApprovalReceiptMark positive={positive} /> : null}
        <span>{receiptLabel}</span>
      </span>
    );
  }

  return (
    <>
      {primaryOptions.map((option) => {
        const buttonProps = {
          disabled: disabled || isResponding || !canRespond,
          "aria-description": option.warning,
          onClick: () => submitDecision(option.decision),
        };
        const content = (
          <>
            {option.warning ? <TriangleAlertIcon className="size-3 shrink-0" /> : null}
            <span>{option.label}</span>
          </>
        );
        const variant =
          option.decision === "accept"
            ? risk === "high" && option.warning
              ? "destructive"
              : "default"
            : option.warning
              ? "warning-outline"
              : "outline";
        const button = (
          <Button key={option.decision} {...buttonProps} size="sm-multiline" variant={variant}>
            {content}
          </Button>
        );
        return option.warning ? (
          <SharedTooltipTrigger key={option.decision} render={button} label={option.warning} />
        ) : (
          button
        );
      })}
      {moreOptions.length > 0 ? (
        <Menu>
          <MenuTrigger
            disabled={disabled || isResponding || !canRespond}
            render={
              <Button size="icon-sm" variant="outline" aria-label={gt`More approval options`} />
            }
          >
            <EllipsisIcon />
          </MenuTrigger>
          <MenuPopup {...composerFloatingLayerProps} side="top" align="end" width="content">
            {moreOptions.map((option) => {
              const item = (
                <MenuItem
                  key={option.decision}
                  disabled={disabled || isResponding || !canRespond}
                  aria-description={option.warning}
                  onClick={() => submitDecision(option.decision)}
                >
                  {option.warning ? <TriangleAlertIcon className="size-3 text-warning" /> : null}
                  <span className="min-w-0 whitespace-normal wrap-break-word">{option.label}</span>
                </MenuItem>
              );
              return option.warning ? (
                <SharedTooltipTrigger key={option.decision} render={item} label={option.warning} />
              ) : (
                item
              );
            })}
          </MenuPopup>
        </Menu>
      ) : null}
    </>
  );
});
