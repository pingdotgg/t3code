import { useAtomValue } from "@effect/atom-react";
import { type ManagedTunnelUpgrade, tunnelOffMessage } from "@t3tools/client-runtime/relay";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type RelayClientEnvironmentRecord,
  T3CHAT_PLAN_TUNNEL_LIMITS,
} from "@t3tools/contracts/relay";
import { TriangleAlertIcon } from "lucide-react";
import { mSource, msg, T, useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";

import type { MessageResolver } from "../../i18n/messages";
import { cn } from "../../lib/utils";
import { environmentSession } from "../../state/session";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";

// Above this, one slot per tunnel is too thin to read, so the bar fills instead.
const MAX_SEGMENTS = 10;

export const T3CHAT_SUBSCRIPTION_URL = "https://t3.chat/settings/subscription";

/** Components pass `useMessages()` so the copy follows a language switch. */
export function tunnelUpgradeCopy(
  upgrade: Exclude<ManagedTunnelUpgrade, null>,
  resolve: MessageResolver = mSource,
): string {
  const { pro, premier } = T3CHAT_PLAN_TUNNEL_LIMITS;
  switch (upgrade) {
    case "link":
      return resolve(
        msg`Link T3 Chat Pro for up to ${{ pro }} tunnels, or Premier for up to ${{ premier }}.`,
      );
    case "pro":
      return resolve(
        msg`Upgrade to T3 Chat Pro for up to ${{ pro }} tunnels, or Premier for up to ${{ premier }}.`,
      );
    case "premier":
      return resolve(msg`Upgrade to T3 Chat Premier for up to ${{ premier }} tunnels.`);
  }
}

/** Holds the meter's height while usage loads, so the rows below it stay put. */
export function TunnelUsageMeterSkeleton() {
  return (
    <div aria-hidden className="flex max-w-sm flex-col gap-1.5">
      <div className="flex h-4 items-center">
        <Skeleton shape="pill" className="h-3 w-32" />
      </div>
      <Skeleton shape="pill" className="h-1.5 w-full" />
    </div>
  );
}

/** "2 of 3 tunnels in use" with one bar slot per tunnel. */
export function TunnelUsageMeter({
  used,
  limit,
  action,
  className,
}: {
  readonly used: number;
  readonly limit: number;
  readonly action?: ReactNode;
  readonly className?: string;
}) {
  const gt = useGT();
  const full = used >= limit;
  const fill = full ? "bg-warning" : "bg-foreground/72";
  return (
    <div className={cn("flex max-w-sm flex-col gap-1.5", className)}>
      <div className="flex items-baseline justify-between gap-3 text-xs">
        <span className={cn("tabular-nums", full ? "text-warning-foreground" : "text-foreground")}>
          {gt`${{ used }} of ${{ limit }} tunnels in use`}
        </span>
        {action}
      </div>
      <div
        role="meter"
        aria-label={gt`T3 Connect tunnels in use`}
        aria-valuemin={0}
        aria-valuemax={limit}
        aria-valuenow={used}
        className="flex h-1.5 gap-1"
      >
        {limit <= MAX_SEGMENTS ? (
          Array.from({ length: limit }, (_, index) => (
            <span
              key={index}
              className={cn("flex-1 rounded-full", index < used ? fill : "bg-muted")}
            />
          ))
        ) : (
          <span className="flex-1 overflow-hidden rounded-full bg-muted">
            <span
              className={cn("block h-full rounded-full", fill)}
              style={{ width: `${Math.min(100, (used / limit) * 100)}%` }}
            />
          </span>
        )}
      </div>
    </div>
  );
}

/** Confirms turning off a tunnel, or picks the machine that gives up its tunnel for another. */
function TunnelPanel({
  title,
  description,
  children,
}: {
  readonly title: string;
  readonly description: string;
  readonly children: ReactNode;
}) {
  return (
    <div
      role="group"
      aria-label={title}
      className="rounded-lg border border-input bg-muted/32 px-4 py-3 shadow-xs/5"
    >
      <p className="text-sm font-medium text-foreground">{title}</p>
      <p className="mt-1 max-w-xl text-xs leading-4.5 text-muted-foreground">{description}</p>
      <div className="mt-3 flex flex-wrap justify-end gap-2">{children}</div>
    </div>
  );
}

export function TunnelOffConfirmation({
  environmentId,
  machine,
  pending,
  onCancel,
  onConfirm,
}: {
  readonly environmentId: EnvironmentId;
  readonly machine: string;
  readonly pending: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const connection = useAtomValue(environmentSession.preparedConnectionValueAtom(environmentId));
  return (
    <TunnelPanel
      title={gt`Turn off the tunnel for ${{ machine }}?`}
      description={tunnelOffMessage(connection, m)}
    >
      <Button size="sm" variant="ghost" disabled={pending} onClick={onCancel}>
        <T>Cancel</T>
      </Button>
      <Button size="sm" disabled={pending} onClick={onConfirm}>
        {pending ? gt`Turning off…` : gt`Turn off tunnel`}
      </Button>
    </TunnelPanel>
  );
}

/** Offers the account's other tunnels when a machine wants one and none is left. */
export function TunnelSwapPicker({
  machine,
  limit,
  candidates,
  pending,
  onCancel,
  onPick,
}: {
  readonly machine: string;
  readonly limit: number;
  readonly candidates: ReadonlyArray<RelayClientEnvironmentRecord>;
  readonly pending: boolean;
  readonly onCancel: () => void;
  readonly onPick: (environmentId: EnvironmentId) => void;
}) {
  const gt = useGT();
  return (
    <TunnelPanel
      title={gt`All ${{ limit }} tunnels are in use`}
      description={
        candidates.length > 0
          ? gt`Choose a machine to give up its tunnel for ${{ machine }}. You can still reach it over LAN or Tailscale, but its webhooks, guest links and cloud MCP apps stop working.`
          : gt`The machines using them need a T3 Code update before they can work without a tunnel.`
      }
    >
      <Button size="sm" variant="ghost" disabled={pending} onClick={onCancel}>
        <T>Cancel</T>
      </Button>
      {candidates.map((candidate) => (
        <Button
          key={candidate.environmentId}
          size="sm"
          variant="outline"
          disabled={pending}
          onClick={() => onPick(candidate.environmentId)}
        >
          {gt`Turn off ${{ machine: candidate.label }}`}
        </Button>
      ))}
    </TunnelPanel>
  );
}

/** Shown when the relay refuses a new tunnel because the account is at its cap. */
export function TunnelLimitAlert({
  upgrade,
  onLinkT3Chat,
  onManageTunnels,
}: {
  readonly upgrade: ManagedTunnelUpgrade;
  readonly onLinkT3Chat: (() => void) | null;
  readonly onManageTunnels: (() => void) | null;
}) {
  const gt = useGT();
  const action =
    upgrade === "link" && onLinkT3Chat ? (
      <Button size="sm" onClick={onLinkT3Chat}>
        <T>Link T3 Chat</T>
      </Button>
    ) : upgrade === "pro" || upgrade === "premier" ? (
      <Button
        size="sm"
        render={<a href={T3CHAT_SUBSCRIPTION_URL} target="_blank" rel="noopener noreferrer" />}
      >
        <T>Upgrade on T3 Chat</T>
      </Button>
    ) : onManageTunnels ? (
      <Button size="sm" variant="outline" onClick={onManageTunnels}>
        <T>Manage tunnels</T>
      </Button>
    ) : null;
  return (
    <Alert variant="warning">
      <TriangleAlertIcon />
      <AlertTitle>
        <T>You&apos;re out of tunnels (they cost us money).</T>
      </AlertTitle>
      <AlertDescription>
        {upgrade === "link"
          ? gt`Switch to Tailscale or get more tunnels by linking your T3 Chat sub (sorry!)`
          : upgrade
            ? gt`Switch to Tailscale or get more tunnels by upgrading your T3 Chat sub (sorry!)`
            : gt`Switch to Tailscale or turn off a tunnel on another machine (sorry!)`}
      </AlertDescription>
      {action ? <AlertAction>{action}</AlertAction> : null}
    </Alert>
  );
}
