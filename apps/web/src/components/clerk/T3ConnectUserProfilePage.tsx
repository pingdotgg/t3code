import { relayLinkedAtLabel, relayRemovalCopy } from "@t3tools/client-runtime/connection";
import { findErrorTraceId, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { ServerIcon } from "lucide-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { useRef, useState } from "react";

import {
  deregisterManagedRelayEnvironmentCommand,
  useManagedRelayEnvironments,
  useManagedRelayHostRequests,
  useManagedTunnelUsage,
} from "../../cloud/managedRelayState";
import { relayFailureReason } from "../../cloud/relayFailureReason";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { useAtomCommand } from "../../state/use-atom-command";
import { T3ConnectHostRequests } from "../cloud/HostRequests";
import { T3CHAT_SUBSCRIPTION_URL, TunnelUsageMeter, tunnelUpgradeCopy } from "../cloud/TunnelUsage";
import { Button, InlineButton } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";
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

function endpointLabel(
  environment: RelayClientEnvironmentRecord,
  resolve: MessageResolver,
): string {
  return environment.endpoint.providerKind === "cloudflare_tunnel"
    ? resolve(msg("Managed tunnel"))
    : resolve(msg("Activity publishing only"));
}

function T3ConnectEnvironmentRow(props: {
  readonly environment: RelayClientEnvironmentRecord;
  readonly confirmationOpen: boolean;
  readonly mutationPending: boolean;
  readonly onConfirmationChange: (open: boolean) => void;
  readonly onDeregister: () => void;
}) {
  const { environment } = props;
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  return (
    <ClerkUserProfileRow icon={<ServerIcon className="size-4" />}>
      <Collapsible open={props.confirmationOpen} onOpenChange={props.onConfirmationChange}>
        <div className="flex items-start gap-4">
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-sm leading-4.5 font-medium text-foreground">
              {environment.label}
            </h3>
            <p className="mt-1 text-xs leading-4.5 text-muted-foreground">
              {relayLinkedAtLabel(environment.linkedAt, m, locale)} ·{" "}
              {endpointLabel(environment, m)}
            </p>
          </div>
          <CollapsibleTrigger
            render={
              <Button size="sm" variant="destructive-outline" disabled={props.mutationPending}>
                {gt`Remove from T3 Connect…`}
              </Button>
            }
          />
        </div>

        <CollapsiblePanel>
          <div className="pt-3">
            <div
              className="rounded-lg border border-input bg-muted/32 px-5 py-4 shadow-xs/5"
              role="group"
              aria-label={m(relayRemovalCopy.title(environment.label))}
            >
              <h4 className="text-sm leading-4.5 font-semibold text-foreground">
                {m(relayRemovalCopy.title(environment.label))}
              </h4>
              <p className="mt-4 max-w-xl text-xs leading-4.5 text-muted-foreground">
                {m(relayRemovalCopy.warning)}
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
                  onClick={props.onDeregister}
                >
                  {props.mutationPending ? gt`Removing…` : gt`Remove from T3 Connect`}
                </Button>
              </div>
            </div>
          </div>
        </CollapsiblePanel>
      </Collapsible>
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
  // Captured when the confirmation opens, so a refresh cannot retarget it at a newer link.
  const [confirming, setConfirming] = useState<{
    readonly accountId: string;
    readonly environment: RelayClientEnvironmentRecord;
  } | null>(null);
  const mutationPendingRef = useRef(false);
  const [removedEnvironments, setRemovedEnvironments] = useState<{
    readonly accountId: string | null;
    readonly linkedAtById: ReadonlyMap<EnvironmentId, string>;
  }>({ accountId: null, linkedAtById: new Map() });

  const handleDeregister = async ({
    accountId,
    environment,
  }: {
    readonly accountId: string;
    readonly environment: RelayClientEnvironmentRecord;
  }) => {
    if (mutationPendingRef.current) return;

    mutationPendingRef.current = true;
    setDeregisteringEnvironmentId(environment.environmentId);
    const result = await deregisterEnvironment({
      accountId,
      environmentId: environment.environmentId,
      linkedAt: environment.linkedAt,
    });
    mutationPendingRef.current = false;
    setDeregisteringEnvironmentId(null);
    setConfirming(null);
    if (isAtomCommandInterrupted(result)) return;

    // A failed request may still have removed it, so both lists reload either way.
    environmentsState.refresh();
    void refreshRelayEnvironments();
    if (result._tag === "Success" && !result.value) {
      toastManager.add({
        type: "warning",
        title: gt`This list was out of date`,
        description: gt`${{ label: environment.label }} was already removed or linked again.`,
      });
      return;
    }
    if (result._tag === "Success") {
      setRemovedEnvironments((current) => {
        const linkedAtById = new Map(current.accountId === accountId ? current.linkedAtById : []);
        linkedAtById.set(environment.environmentId, environment.linkedAt);
        return { accountId, linkedAtById };
      });
      toastManager.add({
        type: "success",
        title: gt`Removed ${{ label: environment.label }} from T3 Connect`,
      });
      return;
    }
    const cause = squashAtomCommandFailure(result);
    const message =
      thrownErrorMessage(cause, m) ?? gt`Check the list and try again if it is still there.`;
    const traceId = findErrorTraceId(cause);
    console.error("[t3-connect] Could not remove environment from T3 Connect", {
      environmentId: environment.environmentId,
      message,
      traceId,
      cause,
    });
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not remove ${{ label: environment.label }} from T3 Connect`,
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
                // An open confirmation shows the link it removes, even after a refresh.
                environment={
                  confirming?.environment.environmentId === environment.environmentId
                    ? confirming.environment
                    : environment
                }
                confirmationOpen={
                  confirming?.environment.environmentId === environment.environmentId
                }
                mutationPending={deregisteringEnvironmentId !== null}
                onConfirmationChange={(open) => {
                  const accountId = environmentsState.accountId;
                  setConfirming(open && accountId ? { accountId, environment } : null);
                }}
                onDeregister={() => {
                  // A panel still closing must not submit another row's confirmation.
                  if (confirming?.environment.environmentId === environment.environmentId) {
                    void handleDeregister(confirming);
                  }
                }}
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
