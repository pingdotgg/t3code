import { findErrorTraceId, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { ServerIcon } from "lucide-react";
import { useRef, useState } from "react";

import {
  deregisterManagedRelayEnvironmentCommand,
  useManagedRelayEnvironments,
  useManagedRelayHostRequests,
  useManagedTunnelUsage,
} from "../../cloud/managedRelayState";
import { relayFailureReason } from "@t3tools/client-runtime/relay";
import { useFormattingLocale } from "../../i18n/I18nProvider";
import type { MessageResolver } from "../../i18n/messages";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { useAtomCommand } from "../../state/use-atom-command";
import type { useT3ChatLink } from "../clerk/useT3ChatLink";
import { T3ConnectHostRequests } from "../cloud/HostRequests";
import { T3CHAT_SUBSCRIPTION_URL, TunnelUsageMeter } from "../cloud/TunnelUsage";
import { Button, InlineButton } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { toastManager } from "../ui/toast";
import { stackedThreadToast } from "../ui/toastHelpers";
import { AccountItemRow, AccountSectionRefreshButton } from "./AccountSectionLayout";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

type T3ChatLinkController = ReturnType<typeof useT3ChatLink>;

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
  readonly onDeregister: (environment: RelayClientEnvironmentRecord) => void;
}) {
  const { environment } = props;
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  return (
    <AccountItemRow
      icon={<ServerIcon className="size-4" />}
      align={props.confirmationOpen ? "start" : "center"}
    >
      <Collapsible open={props.confirmationOpen} onOpenChange={props.onConfirmationChange}>
        <div className="flex items-center gap-4">
          <div className="min-w-0 flex-1">
            <h3 dir="auto" className="truncate text-sm leading-4.5 font-medium text-foreground">
              {environment.label}
            </h3>
            <p className="mt-0.5 text-xs leading-4.5 text-muted-foreground">
              {endpointLabel(environment, m)} · {linkedAtLabel(environment.linkedAt, locale, m)}
            </p>
          </div>
          <CollapsibleTrigger
            render={
              <Button size="xs" variant="destructive-outline" disabled={props.mutationPending}>
                <T>Deregister</T>
              </Button>
            }
          />
        </div>

        <CollapsiblePanel>
          <div className="pt-3">
            <div
              className="rounded-lg border border-input bg-muted/32 px-4 py-3 shadow-xs/5"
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
              <p className="mt-2 max-w-xl text-xs leading-4.5 text-muted-foreground">
                <T>
                  T3 Connect access will be revoked, any managed tunnel will be removed, and a host
                  space will become available. Local connections on your devices are not changed.
                </T>
              </p>
              <div className="mt-3 flex justify-end gap-2">
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={props.mutationPending}
                  onClick={() => props.onConfirmationChange(false)}
                >
                  <T>Cancel</T>
                </Button>
                <Button
                  size="xs"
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
    </AccountItemRow>
  );
}

function T3ConnectTunnelUsageRow({ t3Chat }: { readonly t3Chat: T3ChatLinkController }) {
  const usage = useManagedTunnelUsage();
  const gt = useGT();
  if (usage.used === null || usage.limit === null) return null;
  const action =
    usage.upgrade === "link" && !t3Chat.linkUrl ? (
      <InlineButton disabled={t3Chat.pending !== null} onClick={() => void t3Chat.link()}>
        {t3Chat.pending === "link" ? gt`Opening…` : gt`Link T3 Chat`}
      </InlineButton>
    ) : usage.upgrade === "pro" || usage.upgrade === "premier" ? (
      <a
        className="text-muted-foreground underline hover:text-foreground"
        href={T3CHAT_SUBSCRIPTION_URL}
        target="_blank"
        rel="noopener noreferrer"
      >
        <T>Upgrade on T3 Chat</T>
      </a>
    ) : null;
  return (
    <div className="px-3 py-3 sm:px-4">
      <TunnelUsageMeter used={usage.used} limit={usage.limit} action={action} />
      {usage.upgrade === "link" && t3Chat.linkUrl ? (
        <p className="mt-2 text-xs leading-4.5 text-muted-foreground">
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
        </p>
      ) : null}
    </div>
  );
}

export function AccountT3ConnectSection({ t3Chat }: { readonly t3Chat: T3ChatLinkController }) {
  const m = useMessages();
  const setting = useSearchableSetting();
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
        description: gt`T3 Connect access was revoked and a host space is now available.`,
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
  const usage = useManagedTunnelUsage();
  const hostRequests = useManagedRelayHostRequests();
  const refreshAll = () => {
    usage.refresh();
    hostRequests.refresh();
  };
  const isInitialLoad =
    !environmentsState.accountId || (environmentsState.data === null && !environmentsState.error);

  return (
    <SettingsSection
      {...setting("account-t3-connect")}
      headerAction={
        <AccountSectionRefreshButton
          disabled={deregisteringEnvironmentId !== null}
          isPending={environmentsState.isPending}
          label={gt`Refresh T3 Connect`}
          onClick={refreshAll}
        />
      }
    >
      <T3ConnectHostRequests />
      <T3ConnectTunnelUsageRow t3Chat={t3Chat} />

      {environmentsState.error ? (
        <div className="px-3 py-3 text-xs sm:px-4" role="alert">
          <p className="font-medium text-destructive-foreground">
            <T>Could not load T3 Connect environments</T>
          </p>
          <p className="mt-1 text-xs text-muted-foreground">{environmentsState.error}</p>
        </div>
      ) : null}

      {isInitialLoad ? (
        <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4" role="status">
          <T>Loading environments…</T>
        </p>
      ) : environments.length > 0 ? (
        <ul className="divide-y divide-border/50">
          {environments.map((environment) => (
            <li key={environment.environmentId}>
              <T3ConnectEnvironmentRow
                environment={environment}
                confirmationOpen={confirmingEnvironmentId === environment.environmentId}
                mutationPending={deregisteringEnvironmentId !== null}
                onConfirmationChange={(open) =>
                  setConfirmingEnvironmentId(open ? environment.environmentId : null)
                }
                onDeregister={(selected) => void handleDeregister(selected)}
              />
            </li>
          ))}
        </ul>
      ) : environmentsState.error ? null : (
        <SettingsRow
          title={<T>No T3 Connect environments</T>}
          description={
            <T>
              Link an environment from its local Settings to make it available through T3 Connect.
            </T>
          }
        />
      )}
    </SettingsSection>
  );
}
