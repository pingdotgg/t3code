import { findErrorTraceId, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  connectMachineAccess,
  connectMachineNetworks,
  tunnelsToFree,
} from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { ServerIcon } from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { useRef, useState } from "react";

import {
  deregisterManagedRelayEnvironmentCommand,
  useManagedRelayEnvironments,
  useManagedRelayHostRequests,
  useManagedTunnelUsage,
} from "../../cloud/managedRelayState";
import { relayFailureReason } from "@t3tools/client-runtime/relay";
import {
  type ConnectTunnelSwitch,
  useConnectTunnelSwitch,
} from "../../cloud/useConnectTunnelSwitch";
import { useEnvironmentConnected } from "../../state/environments";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { useAtomCommand } from "../../state/use-atom-command";
import { T3ConnectHostRequests } from "../cloud/HostRequests";
import {
  T3CHAT_SUBSCRIPTION_URL,
  TunnelOffConfirmation,
  TunnelSwapPicker,
  TunnelUsageMeter,
  tunnelUpgradeCopy,
} from "../cloud/TunnelUsage";
import { Button, InlineButton } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { stackedThreadToast } from "../ui/toastHelpers";
import {
  ClerkUserProfilePage,
  ClerkUserProfileRefreshButton,
  ClerkUserProfileRow,
} from "./ClerkUserProfilePage";
import { type MessageResolver } from "../../i18n/messages";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { useT3ChatLink } from "./useT3ChatLink";

function linkedAtLabel(
  value: string,
  locale: string | undefined,
  resolve: MessageResolver,
): string {
  const linkedAt = new Date(value);
  return Number.isNaN(linkedAt.getTime())
    ? resolve(msg("Link date unavailable"))
    : resolve(
        msg`Linked ${{ date: new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(linkedAt) }}`,
      );
}

/** "Linked Dec 1 · LAN, Tailscale": how devices reach the machine besides its tunnel. */
function machineDetails(
  environment: RelayClientEnvironmentRecord,
  locale: string | undefined,
  resolve: MessageResolver,
): string {
  const networks = connectMachineNetworks(environment);
  return [
    linkedAtLabel(environment.linkedAt, locale, resolve),
    ...(connectMachineAccess(environment) === "none"
      ? [resolve(msg("Activity publishing only"))]
      : networks.length > 0
        ? [networks.join(", ")]
        : []),
  ].join(" · ");
}

/** Turning a tunnel on asks the machine, so this device has to be connected to it. */
function TunnelToggle({
  environment,
  tunnel,
  onTurnOff,
}: {
  readonly environment: RelayClientEnvironmentRecord;
  readonly tunnel: ConnectTunnelSwitch;
  readonly onTurnOff: () => void;
}) {
  const gt = useGT();
  const connected = useEnvironmentConnected(environment.environmentId);
  const access = connectMachineAccess(environment);
  if (access === "none") return null;
  const on = access === "tunnel";
  const blocked = on
    ? environment.directAccess
      ? null
      : gt`Update T3 Code on ${{ machine: environment.label }} to use it without a tunnel.`
    : connected
      ? null
      : gt`Connect this device to ${{ machine: environment.label }} first. Only the machine can start its tunnel.`;
  const control = (
    <Switch
      aria-label={gt`Tunnel for ${{ machine: environment.label }}`}
      checked={on}
      disabled={blocked !== null || tunnel.pendingId !== null}
      onCheckedChange={(enabled) =>
        enabled
          ? void tunnel.switchTunnel({ environmentId: environment.environmentId, enabled: true })
          : onTurnOff()
      }
    />
  );
  return (
    <div className="flex h-7 items-center gap-2 text-xs text-muted-foreground">
      <span aria-hidden>
        <T>Tunnel</T>
      </span>
      {blocked === null ? (
        control
      ) : (
        <SharedTooltipTrigger
          render={<span className="inline-flex">{control}</span>}
          label={blocked}
        />
      )}
    </div>
  );
}

function T3ConnectEnvironmentRow(props: {
  readonly environment: RelayClientEnvironmentRecord;
  readonly environments: ReadonlyArray<RelayClientEnvironmentRecord>;
  readonly tunnel: ConnectTunnelSwitch;
  readonly confirmationOpen: boolean;
  readonly mutationPending: boolean;
  readonly onConfirmationChange: (open: boolean) => void;
  readonly onDeregister: (environment: RelayClientEnvironmentRecord) => void;
}) {
  const { environment, tunnel } = props;
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const [confirmingTunnelOff, setConfirmingTunnelOff] = useState(false);
  const limitReached =
    tunnel.limitReached?.environmentId === environment.environmentId ? tunnel.limitReached : null;
  const { environmentId } = environment;
  const pending = tunnel.pendingId !== null;
  return (
    <ClerkUserProfileRow icon={<ServerIcon className="size-4" />}>
      <Collapsible open={props.confirmationOpen} onOpenChange={props.onConfirmationChange}>
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:gap-4">
          <div className="min-w-0 flex-1">
            <h3 dir="auto" className="truncate text-sm leading-4.5 font-medium text-foreground">
              {environment.label}
            </h3>
            <p className="mt-1 text-xs leading-4.5 text-muted-foreground">
              {machineDetails(environment, locale, m)}
            </p>
          </div>
          <div className="flex shrink-0 items-center justify-between gap-4">
            <TunnelToggle
              environment={environment}
              tunnel={tunnel}
              onTurnOff={() => setConfirmingTunnelOff(true)}
            />
            <CollapsibleTrigger
              render={
                <Button size="sm" variant="destructive-outline" disabled={props.mutationPending}>
                  <T>Deregister</T>
                </Button>
              }
            />
          </div>
        </div>

        <CollapsiblePanel>
          <div className="pt-3">
            <div
              className="rounded-lg border border-input bg-muted/32 px-5 py-4 shadow-xs/5"
              role="group"
              aria-label={gt`Confirm deregistration of ${{ environment: environment.label }}`}
            >
              <h4 className="text-sm leading-4.5 font-semibold text-foreground">
                <T>Deregister server</T>
              </h4>
              <p className="mt-1 text-xs leading-4.5 text-muted-foreground">
                <T>
                  “<Var>{environment.label}</Var>” will be removed from this account.
                </T>
              </p>
              <p className="mt-4 max-w-xl text-xs leading-4.5 text-muted-foreground">
                <T>
                  T3 Connect access will be revoked and any tunnel will be removed. Local
                  connections on your devices are not changed.
                </T>
              </p>
              <div className="mt-4 flex justify-end gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={props.mutationPending}
                  onClick={() => props.onConfirmationChange(false)}
                >
                  <T>Cancel</T>
                </Button>
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={props.mutationPending}
                  onClick={() => props.onDeregister(environment)}
                >
                  {props.mutationPending ? gt`Deregistering…` : gt`Deregister`}
                </Button>
              </div>
            </div>
          </div>
        </CollapsiblePanel>
      </Collapsible>
      {confirmingTunnelOff && connectMachineAccess(environment) === "tunnel" ? (
        <div className="pt-3">
          <TunnelOffConfirmation
            environmentId={environmentId}
            machine={environment.label}
            pending={pending}
            onCancel={() => setConfirmingTunnelOff(false)}
            onConfirm={async () => {
              if (await tunnel.switchTunnel({ environmentId, enabled: false })) {
                setConfirmingTunnelOff(false);
              }
            }}
          />
        </div>
      ) : null}
      {limitReached !== null ? (
        <div className="pt-3">
          <TunnelSwapPicker
            machine={environment.label}
            limit={limitReached.limit}
            candidates={tunnelsToFree(props.environments, environmentId)}
            pending={pending}
            onCancel={tunnel.dismissLimit}
            onPick={(insteadOf) =>
              void tunnel.switchTunnel({ environmentId, enabled: true, insteadOf })
            }
          />
        </div>
      ) : null}
    </ClerkUserProfileRow>
  );
}

function T3ConnectTunnelUsage() {
  const usage = useManagedTunnelUsage();
  const t3Chat = useT3ChatLink();
  const gt = useGT();
  const m = useMessages();
  if (usage.used === null || usage.limit === null) return null;
  return (
    <div className="border-t py-4">
      <TunnelUsageMeter used={usage.used} limit={usage.limit} />
      {usage.upgrade ? (
        <p className="mt-2 text-xs leading-4.5 text-muted-foreground">
          {usage.upgrade === "link" && t3Chat.linkUrl ? (
            <T>
              Confirm on{" "}
              <a
                className="underline"
                href={t3Chat.linkUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                t3.chat
              </a>
              , then select Refresh.
            </T>
          ) : (
            <>
              {tunnelUpgradeCopy(usage.upgrade, m)}{" "}
              {usage.upgrade === "link" ? (
                <InlineButton disabled={t3Chat.pending !== null} onClick={() => void t3Chat.link()}>
                  {t3Chat.pending === "link" ? gt`Opening…` : gt`Link T3 Chat`}
                </InlineButton>
              ) : (
                <a
                  className="underline"
                  href={T3CHAT_SUBSCRIPTION_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <T>Upgrade on T3 Chat</T>
                </a>
              )}
            </>
          )}
        </p>
      ) : null}
    </div>
  );
}

export function T3ConnectUserProfilePage() {
  const m = useMessages();
  const environmentsState = useManagedRelayEnvironments();
  const gt = useGT();
  const deregisterEnvironment = useAtomCommand(deregisterManagedRelayEnvironmentCommand, {
    reportFailure: false,
  });
  const refreshRelayEnvironments = useAtomCommand(relayEnvironmentDiscovery.refreshAfterMutation, {
    reportFailure: false,
  });
  const [deregisteringEnvironmentId, setDeregisteringEnvironmentId] =
    useState<EnvironmentId | null>(null);
  const [confirmingEnvironmentId, setConfirmingEnvironmentId] = useState<EnvironmentId | null>(
    null,
  );
  const mutationPendingRef = useRef(false);
  const [removedEnvironments, setRemovedEnvironments] = useState<{
    readonly accountId: string | null;
    readonly linkedAtById: ReadonlyMap<EnvironmentId, string>;
  }>({ accountId: null, linkedAtById: new Map() });

  const handleDeregister = async (environment: RelayClientEnvironmentRecord) => {
    const accountId = environmentsState.accountId;
    if (!accountId || mutationPendingRef.current) return;

    mutationPendingRef.current = true;
    setDeregisteringEnvironmentId(environment.environmentId);
    const result = await deregisterEnvironment({
      accountId,
      environmentId: environment.environmentId,
    });
    mutationPendingRef.current = false;
    setDeregisteringEnvironmentId(null);
    setConfirmingEnvironmentId(null);

    if (result._tag === "Success") {
      setRemovedEnvironments((current) => {
        const linkedAtById = new Map(current.accountId === accountId ? current.linkedAtById : []);
        linkedAtById.set(environment.environmentId, environment.linkedAt);
        return { accountId, linkedAtById };
      });
      environmentsState.refresh();
      void refreshRelayEnvironments();
      toastManager.add({
        type: "success",
        title: gt`Server deregistered`,
        description: gt`T3 Connect access was revoked.`,
      });
      return;
    }
    if (isAtomCommandInterrupted(result)) return;

    // The relay may have removed it before failing.
    environmentsState.refresh();
    const cause = squashAtomCommandFailure(result);
    const message = thrownErrorMessage(cause, m) ?? gt`Could not deregister the server.`;
    const traceId = findErrorTraceId(cause);
    console.error("[t3-connect] Could not deregister environment", {
      environmentId: environment.environmentId,
      message,
      traceId,
      cause,
    });
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not deregister server`,
        description: relayFailureReason(cause, m) ?? message,
        ...(traceId
          ? {
              actionProps: {
                children: gt`Copy trace ID`,
                onClick: () => void navigator.clipboard?.writeText(traceId),
              },
              actionVariant: "outline",
            }
          : {}),
        data: { hideCopyButton: true },
      }),
    );
  };

  const removedEnvironmentLinkedAt =
    removedEnvironments.accountId === environmentsState.accountId
      ? removedEnvironments.linkedAtById
      : new Map<EnvironmentId, string>();
  const environments = (environmentsState.data ?? []).filter(
    (environment) =>
      removedEnvironmentLinkedAt.get(environment.environmentId) !== environment.linkedAt,
  );
  const tunnel = useConnectTunnelSwitch();
  const usage = useManagedTunnelUsage();
  const hostRequests = useManagedRelayHostRequests();
  const refreshAll = () => {
    usage.refresh();
    hostRequests.refresh();
  };
  const isInitialLoad =
    !environmentsState.accountId || (environmentsState.data === null && !environmentsState.error);

  return (
    <ClerkUserProfilePage
      title="T3 Connect"
      description={gt`Environments registered to your account. Connections on this device are managed in Settings.`}
      action={
        <ClerkUserProfileRefreshButton
          disabled={deregisteringEnvironmentId !== null}
          isPending={environmentsState.isPending}
          onClick={refreshAll}
        />
      }
    >
      <div>
        <T3ConnectHostRequests />
        <T3ConnectTunnelUsage />
        {environmentsState.error ? (
          <div className="mb-4 border-t border-destructive/35 py-3 text-xs" role="alert">
            <p className="font-medium text-destructive-foreground">
              <T>Could not load T3 Connect environments</T>
            </p>
            <p className="mt-1 text-xs text-muted-foreground">{environmentsState.error}</p>
          </div>
        ) : null}

        {isInitialLoad ? (
          <p className="border-t py-4 text-xs text-muted-foreground" role="status">
            <T>Loading environments…</T>
          </p>
        ) : environments.length > 0 ? (
          <ul className="border-t">
            {environments.map((environment) => (
              <T3ConnectEnvironmentRow
                key={environment.environmentId}
                environment={environment}
                environments={environments}
                tunnel={tunnel}
                confirmationOpen={confirmingEnvironmentId === environment.environmentId}
                mutationPending={deregisteringEnvironmentId !== null}
                onConfirmationChange={(open) =>
                  setConfirmingEnvironmentId(open ? environment.environmentId : null)
                }
                onDeregister={(selected) => void handleDeregister(selected)}
              />
            ))}
          </ul>
        ) : environmentsState.error ? null : (
          <div className="border-t">
            <Empty size="compact">
              <EmptyMedia variant="icon">
                <ServerIcon />
              </EmptyMedia>
              <EmptyHeader>
                <EmptyTitle>
                  <T>No T3 Connect environments</T>
                </EmptyTitle>
                <EmptyDescription>
                  <T>
                    Link an environment from its local Settings to make it available through T3
                    Connect.
                  </T>
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          </div>
        )}
      </div>
    </ClerkUserProfilePage>
  );
}
