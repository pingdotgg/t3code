import {
  type ProviderApprovalDecision,
  type ProviderApprovalOption,
  type RuntimeRequestId,
} from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import type { KeyboardEvent, ReactElement } from "react";
import { ShieldIcon, TriangleAlertIcon } from "lucide-react";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { composerFloatingLayerProps } from "./composerEventScope";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { Unresolved } from "~/i18n/messages";

interface ComposerPendingApprovalActionsProps {
  designLabels?: boolean;
  showShortcutHints?: boolean;
  requestId: RuntimeRequestId;
  isResponding: boolean;
  canRespond: boolean;
  disabled?: boolean;
  options?: ReadonlyArray<ProviderApprovalOption> | undefined;
  /** Selected state of "Always allow this session". */
  alwaysAllow?: boolean;
  onAlwaysAllowChange?: (checked: boolean) => void;
  onRespondToApproval: (
    requestId: RuntimeRequestId,
    decision: ProviderApprovalDecision,
  ) => Promise<unknown>;
}

export const DEFAULT_APPROVAL_OPTIONS = [
  {
    decision: "cancel",
    label: msg({ context: "verb, response to an approval request" })`Cancel`,
  },
  {
    decision: "decline",
    label: msg({ context: "verb, response to an approval request" })`Deny`,
  },
  { decision: "acceptForSession", label: msg("Always allow this session") },
  {
    decision: "accept",
    label: msg({ context: "verb, response to an approval request" })`Allow`,
  },
] satisfies ReadonlyArray<Unresolved<ProviderApprovalOption>>;

/**
 * Allow sends accept, or accept for the session when
 * the session toggle is on. Providers that only advertise a broader accept get that.
 */
export function resolveApprovalPrimaryDecision<
  Option extends Pick<ProviderApprovalOption, "decision">,
>(options: ReadonlyArray<Option>, alwaysAllow: boolean): Option | null {
  const accept = options.find((option) => option.decision === "accept");
  const acceptForSession = options.find((option) => option.decision === "acceptForSession");
  if (accept && acceptForSession && alwaysAllow) return acceptForSession;
  return (
    accept ??
    acceptForSession ??
    options.find((option) => option.decision === "acceptAlways") ??
    null
  );
}

export function ComposerPendingApprovalActions({
  designLabels = false,
  showShortcutHints = true,
  requestId,
  isResponding,
  canRespond,
  disabled: permissionDisabled = false,
  options: providerOptions,
  alwaysAllow = false,
  onAlwaysAllowChange,
  onRespondToApproval,
}: ComposerPendingApprovalActionsProps) {
  const gt = useGT();
  const m = useMessages();
  // Provider options carry server-authored labels; only the built-in defaults are translated.
  const defaultOptions = providerOptions === undefined;
  const options: ReadonlyArray<ProviderApprovalOption> =
    providerOptions ??
    DEFAULT_APPROVAL_OPTIONS.map((option) => ({ ...option, label: m(option.label) }));
  const accept = options.find((option) => option.decision === "accept");
  const acceptForSession = options.find((option) => option.decision === "acceptForSession");
  // Offer the session toggle only when it changes what Allow sends.
  const sessionOption = accept && acceptForSession ? acceptForSession : null;
  const primary = resolveApprovalPrimaryDecision(options, false);
  const decline = options.find((option) => option.decision === "decline");
  const moreOptions = options.filter(
    (option) =>
      option !== decline &&
      option !== primary &&
      option !== sessionOption &&
      option.decision !== primary?.decision,
  );
  const disabled = permissionDisabled || isResponding || !canRespond;
  const allowDecision =
    sessionOption && alwaysAllow ? sessionOption.decision : (primary?.decision ?? null);
  const allowWarning = sessionOption && alwaysAllow ? sessionOption.warning : primary?.warning;

  const withWarning = (warning: string | undefined, node: ReactElement) =>
    warning ? <SharedTooltipTrigger render={node} label={warning} /> : node;

  const onActionsKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (
      (event.key !== "ArrowLeft" && event.key !== "ArrowRight") ||
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey
    ) {
      return;
    }
    const target = event.target;
    if (!(target instanceof HTMLButtonElement)) return;
    const buttons = [
      ...event.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
    ];
    const index = buttons.indexOf(target);
    if (index < 0 || buttons.length < 2) return;
    event.preventDefault();
    const step = event.key === "ArrowRight" ? 1 : -1;
    buttons[(index + step + buttons.length) % buttons.length]?.focus();
  };

  return (
    <div
      className="flex min-w-0 grow basis-72 flex-wrap items-center justify-end gap-2"
      onKeyDown={onActionsKeyDown}
    >
      {sessionOption ? (
        <Button
          size="sm"
          variant="secondary"
          disabled={disabled}
          aria-pressed={alwaysAllow}
          data-pressed={alwaysAllow ? "" : undefined}
          aria-description={sessionOption.warning}
          onClick={() => onAlwaysAllowChange?.(!alwaysAllow)}
        >
          <ShieldIcon aria-hidden />
          {sessionOption.label}
          {sessionOption.warning ? (
            <TriangleAlertIcon aria-hidden className="size-3 shrink-0 text-warning-foreground" />
          ) : null}
        </Button>
      ) : null}
      <div className="flex shrink-0 items-center gap-2">
        {moreOptions.length > 0 ? (
          <Menu>
            <MenuTrigger
              disabled={disabled}
              render={<Button size="sm" variant="ghost" aria-label={gt`More approval options`} />}
            >
              {gt({ context: "button that opens more approval options" })`More`}
            </MenuTrigger>
            <MenuPopup {...composerFloatingLayerProps} side="top" align="end" width="content">
              {moreOptions.map((option) => (
                <MenuOption
                  key={option.decision}
                  option={option}
                  label={option.label}
                  disabled={disabled}
                  onSelect={() => void onRespondToApproval(requestId, option.decision)}
                />
              ))}
            </MenuPopup>
          </Menu>
        ) : null}
        {decline
          ? withWarning(
              decline.warning,
              <Button
                key="decline"
                size="sm"
                variant="secondary"
                disabled={disabled}
                aria-description={decline.warning}
                onClick={() => void onRespondToApproval(requestId, decline.decision)}
              >
                {decline.warning ? <TriangleAlertIcon className="size-3 shrink-0" /> : null}
                <span className="max-w-40 truncate">
                  {designLabels && (defaultOptions || decline.label === "Deny")
                    ? gt({ context: "verb, response to an approval request" })`Decline`
                    : decline.label}
                </span>
              </Button>,
            )
          : null}
        {primary && allowDecision
          ? withWarning(
              allowWarning,
              <Button
                key="accept"
                size="sm"
                variant="default"
                disabled={disabled}
                aria-description={allowWarning}
                onClick={() => void onRespondToApproval(requestId, allowDecision)}
              >
                {allowWarning ? <TriangleAlertIcon className="size-3 shrink-0" /> : null}
                <span className="max-w-40 truncate">
                  {designLabels && (defaultOptions || primary.label === "Allow")
                    ? gt({ context: "verb, response to an approval request" })`Approve`
                    : primary.label}
                </span>
                {designLabels && showShortcutHints ? <Kbd aria-hidden>⏎</Kbd> : null}
              </Button>,
            )
          : null}
      </div>
    </div>
  );
}

function MenuOption({
  option,
  label,
  disabled,
  onSelect,
}: {
  option: ProviderApprovalOption;
  label: string;
  disabled: boolean;
  onSelect: () => void;
}) {
  const item = (
    <MenuItem disabled={disabled} aria-description={option.warning} onClick={onSelect}>
      {option.warning ? <TriangleAlertIcon className="size-3 text-warning" /> : null}
      <span className="min-w-0 whitespace-normal wrap-break-word">{label}</span>
    </MenuItem>
  );
  return option.warning ? <SharedTooltipTrigger render={item} label={option.warning} /> : item;
}
