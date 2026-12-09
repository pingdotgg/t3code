import { findErrorTraceId, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  deregisterCleanupOwed,
  deregisterConfirmationText,
  deregisterResultText,
  isDeregisteredResult,
  type ManagedRelayDeregisterResult,
  managedRelaySessionAtom,
} from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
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
import { relayFailureReason } from "../../cloud/relayFailureReason";
import { appAtomRegistry } from "../../rpc/atomRegistry";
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
import { m, type MessageResolver } from "../../i18n/messages";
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

const DEREGISTER_TOAST_TYPE = {
  removed: "success",
  removed_cleanup_incomplete: "warning",
  absent_cleanup_unknown: "warning",
  already_absent: "info",
  stale: "info",
  unsupported: "warning",
  still_listed: "error",
  unconfirmed: "error",
} as const satisfies Record<ManagedRelayDeregisterResult["outcome"], string>;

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
  /** The record as it was when the confirmation opened, or null while closed. */
  readonly confirming: RelayClientEnvironmentRecord | null;
  readonly mutationPending: boolean;
  readonly onConfirmationChange: (open: boolean) => void;
  readonly onDeregister: (environment: RelayClientEnvironmentRecord) => void;
}) {
  const { environment, confirming } = props;
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const unsupported = deregisterResultText({ outcome: "unsupported" }, environment);
  return (
    <ClerkUserProfileRow icon={<ServerIcon className="size-4" />}>
      <Collapsible open={confirming !== null} onOpenChange={props.onConfirmationChange}>
        <div className="flex items-start gap-4">
          <div className="min-w-0 flex-1">
            <h3 className="truncate text-sm leading-4.5 font-medium text-foreground">
              {environment.label}
            </h3>
            <p className="mt-1 text-xs leading-4.5 text-muted-foreground">
              {linkedAtLabel(environment.linkedAt, locale, m)} · {endpointLabel(environment, m)}
            </p>
          </div>
          <CollapsibleTrigger
            render={
              <Button size="sm" variant="destructive-outline" disabled={props.mutationPending}>
                <T>Deregister</T>
              </Button>
            }
          />
        </div>

        <CollapsiblePanel>
          <div className="pt-3">
            <div
              className="rounded-lg border border-input bg-muted/32 px-5 py-4 shadow-xs/5"
              role="group"
              aria-label={gt`Confirm deregistration of ${{ environment: environment.label }}`}
            >
              {confirming?.registrationId === undefined ? (
                <>
                  <h4 className="text-sm leading-4.5 font-semibold text-foreground">
                    {m(unsupported.title)}
                  </h4>
                  <p className="mt-1 max-w-xl text-xs leading-4.5 text-muted-foreground">
                    {m(unsupported.description)}
                  </p>
                </>
              ) : (
                <>
                  <h4 className="text-sm leading-4.5 font-semibold text-foreground">
                    <T>Deregister server</T>
                  </h4>
                  <p className="mt-1 text-xs leading-4.5 text-muted-foreground">
                    <T>
                      “<Var>{confirming.label}</Var>” will be removed from this account.
                    </T>
                  </p>
                  <p className="mt-4 max-w-xl text-xs leading-4.5 text-muted-foreground">
                    {m(deregisterConfirmationText(confirming))}
                  </p>
                </>
              )}
              <div className="mt-4 flex justify-end gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={props.mutationPending}
                  onClick={() => props.onConfirmationChange(false)}
                >
                  <T>Cancel</T>
                </Button>
                {confirming?.registrationId === undefined ? null : (
                  <Button
                    size="sm"
                    variant="destructive"
                    disabled={props.mutationPending}
                    onClick={() => props.onDeregister(confirming)}
                  >
                    {props.mutationPending ? gt`Deregistering…` : gt`Deregister`}
                  </Button>
                )}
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
  // Bound to the account it opened under, so it never carries over to another account's row.
  const [confirming, setConfirming] = useState<{
    readonly accountId: string;
    readonly environment: RelayClientEnvironmentRecord;
  } | null>(null);
  const mutationPendingRef = useRef(false);
  // Hides a removed registration until the list refresh lands. A re-add has a new id and shows.
  const [hiddenRegistrations, setHiddenRegistrations] = useState<{
    readonly accountId: string | null;
    readonly ids: ReadonlySet<string>;
  }>({ accountId: null, ids: new Set() });

  const showDeregisterResult = (
    target: RelayClientEnvironmentRecord,
    accountId: string,
    result: ManagedRelayDeregisterResult,
  ) => {
    const text = deregisterResultText(result, target);
    const traceId = "cause" in result ? findErrorTraceId(result.cause) : null;
    if ("cause" in result) {
      console.warn("[t3-connect] Deregistration reply did not arrive", {
        environmentId: target.environmentId,
        outcome: result.outcome,
        traceId,
        cause: result.cause,
      });
    }
    const cleanupOwed = deregisterCleanupOwed(result);
    const toastId = toastManager.add(
      stackedThreadToast({
        type: DEREGISTER_TOAST_TYPE[result.outcome],
        title: m(text.title),
        description: m(text.description),
        ...(cleanupOwed ? { timeout: 0 } : {}),
        ...(cleanupOwed
          ? {
              actionProps: {
                children: gt`Retry cleanup`,
                onClick: () => {
                  if (mutationPendingRef.current) return;
                  toastManager.close(toastId);
                  void handleDeregister(target, accountId);
                },
              },
            }
          : traceId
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

  const handleDeregister = async (target: RelayClientEnvironmentRecord, accountId: string) => {
    if (mutationPendingRef.current) return;
    if (appAtomRegistry.get(managedRelaySessionAtom)?.accountId !== accountId) {
      setConfirming(null);
      return;
    }

    mutationPendingRef.current = true;
    setDeregisteringEnvironmentId(target.environmentId);
    const result = await deregisterEnvironment({ accountId, environment: target });
    mutationPendingRef.current = false;
    setDeregisteringEnvironmentId(null);
    setConfirming(null);

    // Drop a reply for an account that signed out or switched while it was in flight.
    if (appAtomRegistry.get(managedRelaySessionAtom)?.accountId !== accountId) return;
    if (result._tag === "Success") {
      const { registrationId } = target;
      if (registrationId !== undefined && isDeregisteredResult(result.value)) {
        setHiddenRegistrations((current) => ({
          accountId,
          ids: new Set(current.accountId === accountId ? current.ids : []).add(registrationId),
        }));
      }
      environmentsState.refresh();
      void refreshRelayEnvironments();
      showDeregisterResult(target, accountId, result.value);
      return;
    }
    if (isAtomCommandInterrupted(result)) return;

    const cause = squashAtomCommandFailure(result);
    const message = thrownErrorMessage(cause, m) ?? gt`Could not deregister the server.`;
    const traceId = findErrorTraceId(cause);
    console.error("[t3-connect] Could not deregister environment", {
      environmentId: target.environmentId,
      message,
      traceId,
      cause,
    });
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: gt`Could not deregister server`,
        description: relayFailureReason(cause) ?? message,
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

  const hiddenRegistrationIds =
    hiddenRegistrations.accountId === environmentsState.accountId
      ? hiddenRegistrations.ids
      : new Set<string>();
  const environments = (environmentsState.data ?? []).filter(
    (environment) =>
      environment.registrationId === undefined ||
      !hiddenRegistrationIds.has(environment.registrationId),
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
                environment={environment}
                confirming={
                  confirming?.accountId === environmentsState.accountId &&
                  confirming.environment.environmentId === environment.environmentId
                    ? confirming.environment
                    : null
                }
                mutationPending={deregisteringEnvironmentId !== null}
                onConfirmationChange={(open) =>
                  setConfirming(
                    open && environmentsState.accountId
                      ? { accountId: environmentsState.accountId, environment }
                      : null,
                  )
                }
                onDeregister={(selected) => {
                  if (confirming) void handleDeregister(selected, confirming.accountId);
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
