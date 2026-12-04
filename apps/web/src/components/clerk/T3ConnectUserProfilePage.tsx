import { findErrorTraceId, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { type LinkedMachine, linkedMachineSubtitle } from "@t3tools/client-runtime/live-agents";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { ServerIcon } from "lucide-react";
import { T, useGT, useMessages, Var } from "gt-react";
import { useRef, useState } from "react";

import { useManagedTunnelUsage } from "../../cloud/t3Chat";
import { useRelayEnvironmentDiscovery } from "../../state/environments";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { useAtomCommand } from "../../state/use-atom-command";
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
import { useFormattingLocale } from "../../i18n/I18nProvider";
import { useT3ChatLink } from "./useT3ChatLink";

function T3ConnectEnvironmentRow(props: {
  readonly environment: LinkedMachine;
  readonly confirmationOpen: boolean;
  readonly mutationPending: boolean;
  readonly onConfirmationChange: (open: boolean) => void;
  readonly onDeregister: (environment: LinkedMachine) => void;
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
              {linkedMachineSubtitle(environment, locale, m)}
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
                  T3 Connect access will be revoked for this account. A server no other account
                  links also loses its managed tunnel. Local connections on your devices are not
                  changed.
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
  const discovery = useRelayEnvironmentDiscovery();
  const gt = useGT();
  const m = useMessages();
  const refresh = useAtomCommand(relayEnvironmentDiscovery.refresh, { reportFailure: false });
  const unlinkEnvironment = useAtomCommand(relayEnvironmentDiscovery.unlink, {
    reportFailure: false,
  });
  const [deregisteringEnvironmentId, setDeregisteringEnvironmentId] =
    useState<EnvironmentId | null>(null);
  const [confirmingEnvironmentId, setConfirmingEnvironmentId] = useState<EnvironmentId | null>(
    null,
  );
  const mutationPendingRef = useRef(false);

  const handleDeregister = async (environment: LinkedMachine) => {
    if (mutationPendingRef.current) return;

    mutationPendingRef.current = true;
    setDeregisteringEnvironmentId(environment.environmentId);
    const result = await unlinkEnvironment(environment);
    mutationPendingRef.current = false;
    setDeregisteringEnvironmentId(null);
    setConfirmingEnvironmentId(null);

    // The row leaves the live list on its own once the unlink lands.
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Server deregistered`,
        description: gt`T3 Connect access was revoked for this account.`,
      });
      return;
    }
    if (isAtomCommandInterrupted(result)) return;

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
        description: message,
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

  // Every linked machine, so one with remote access off can still be removed.
  const environments = discovery.machines;
  const error = Option.getOrNull(discovery.error)?.message ?? null;
  const isInitialLoad = discovery.refreshing && environments.length === 0;
  const tunnelUsage = useManagedTunnelUsage();

  return (
    <ClerkUserProfilePage
      title="T3 Connect"
      description={gt`Environments registered to your account. Connections on this device are managed in Settings.`}
      // The list is live, so this reconnects one that failed and reads the T3 Chat plan again.
      action={
        <ClerkUserProfileRefreshButton
          disabled={deregisteringEnvironmentId !== null}
          isPending={discovery.refreshing}
          onClick={() => {
            void refresh();
            tunnelUsage.refresh();
          }}
        />
      }
    >
      <div>
        <T3ConnectTunnelUsage />
        {error ? (
          <div className="mb-4 border-t border-destructive/35 py-3 text-xs" role="alert">
            <p className="font-medium text-destructive-foreground">
              <T>Could not load T3 Connect environments</T>
            </p>
            <p className="mt-1 text-xs text-muted-foreground">{error}</p>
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
                confirmationOpen={confirmingEnvironmentId === environment.environmentId}
                mutationPending={deregisteringEnvironmentId !== null}
                onConfirmationChange={(open) =>
                  setConfirmingEnvironmentId(open ? environment.environmentId : null)
                }
                onDeregister={(selected) => void handleDeregister(selected)}
              />
            ))}
          </ul>
        ) : error ? null : (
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
