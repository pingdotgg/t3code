import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { findErrorTraceId } from "@t3tools/client-runtime/errors";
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
import type { MenuAction } from "@react-native-menu/menu";
import type { EnvironmentId } from "@t3tools/contracts";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { type ReactNode, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { RefreshControl } from "../../components/ui/RefreshControl";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { m, type MessageResolver } from "../../i18n/messages";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { appAtomRegistry } from "../../state/atom-registry";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { useAtomCommand } from "../../state/use-atom-command";
import { HostRequestsSection } from "./HostRequestsSection";
import {
  deregisterManagedRelayEnvironmentCommand,
  useManagedRelayEnvironments,
  useManagedRelayHostRequests,
} from "./managedRelayState";

function linkedAtLabel(value: string, locale: string, resolve: MessageResolver): string {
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

function confirmDeregister(environment: RelayClientEnvironmentRecord, onConfirm: () => void) {
  if (environment.registrationId === undefined) {
    const text = deregisterResultText({ outcome: "unsupported" }, environment);
    Dialog.alert(m(text.title), m(text.description));
    return;
  }
  const title = m(msg("Deregister server?"));
  const message = `${m(msg`“${{ environment: environment.label }}” will be removed from this account.`)} ${m(deregisterConfirmationText(environment))}`;
  Dialog.confirm({
    title,
    message,
    confirmText: m(msg("Deregister")),
    destructive: true,
    onConfirm,
  });
}

export function T3ConnectProfilePage() {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const environmentsState = useManagedRelayEnvironments();
  const hostRequests = useManagedRelayHostRequests();
  const deregisterEnvironment = useAtomCommand(deregisterManagedRelayEnvironmentCommand, {
    reportFailure: false,
  });
  const refreshRelayEnvironments = useAtomCommand(relayEnvironmentDiscovery.refreshAfterMutation, {
    reportFailure: false,
  });
  const [deregisteringEnvironmentId, setDeregisteringEnvironmentId] =
    useState<EnvironmentId | null>(null);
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
    if (result.outcome === "removed") return;
    const text = deregisterResultText(result, target);
    const message = m(text.description);
    const traceId = "cause" in result ? findErrorTraceId(result.cause) : null;
    if ("cause" in result) {
      console.warn("[t3-connect] Deregistration reply did not arrive", {
        environmentId: target.environmentId,
        outcome: result.outcome,
        traceId,
        cause: result.cause,
      });
    }
    const ok = { text: gt`OK`, style: "cancel" as const };
    Dialog.alert(
      m(text.title),
      traceId
        ? gt`${{ message }}

Trace ID: ${{ traceId }}`
        : message,
      deregisterCleanupOwed(result)
        ? [{ text: gt`Retry cleanup`, onPress: () => void handleDeregister(target, accountId) }, ok]
        : traceId
          ? [
              {
                text: gt`Copy trace ID`,
                onPress: () => copyTextWithHaptic(traceId, { target: "connection-trace-id" }),
              },
              ok,
            ]
          : undefined,
    );
  };

  // `accountId` is the account the confirmation opened under; a switch since then drops it.
  const handleDeregister = async (target: RelayClientEnvironmentRecord, accountId: string) => {
    if (mutationPendingRef.current) return;
    if (appAtomRegistry.get(managedRelaySessionAtom)?.accountId !== accountId) return;

    mutationPendingRef.current = true;
    setDeregisteringEnvironmentId(target.environmentId);
    const result = await deregisterEnvironment({ accountId, environment: target });
    mutationPendingRef.current = false;
    setDeregisteringEnvironmentId(null);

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
    const message =
      cause instanceof Error
        ? (errorDisplayMessage(cause, m) ?? cause.message)
        : gt`Could not deregister the server.`;
    const traceId = findErrorTraceId(cause);
    console.error("[t3-connect] Could not deregister environment", {
      environmentId: target.environmentId,
      message,
      traceId,
      cause,
    });
    Dialog.alert(
      gt`Could not deregister server`,
      traceId
        ? gt`${{ message }}

Trace ID: ${{ traceId }}`
        : message,
      traceId
        ? [
            {
              text: gt`Copy trace ID`,
              onPress: () => copyTextWithHaptic(traceId, { target: "connection-trace-id" }),
            },
            { text: gt`OK`, style: "cancel" },
          ]
        : undefined,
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
  const isInitialLoad =
    !environmentsState.accountId || (environmentsState.data === null && !environmentsState.error);
  const errorTraceId = environmentsState.errorTraceId;
  const environmentMenuActions = [
    {
      id: "deregister",
      title: gt`Deregister`,
      image: "trash",
      attributes: { destructive: true },
    },
  ] satisfies MenuAction[];

  return (
    <ScrollView
      className="flex-1 bg-clerk-page"
      contentContainerClassName="pb-8"
      contentInsetAdjustmentBehavior="automatic"
      refreshControl={
        <RefreshControl
          refreshing={environmentsState.isPending && environmentsState.data !== null}
          onRefresh={() => {
            environmentsState.refresh();
            hostRequests.refresh();
          }}
        />
      }
    >
      <HostRequestsSection />
      <ClerkSectionHeader>{gt`Registered servers`}</ClerkSectionHeader>

      {environmentsState.error ? (
        <>
          <ClerkRow
            title={gt`Could not load ${{ product: "T3 Connect" }} environments`}
            subtitle={environmentsState.error}
          />
          {errorTraceId ? (
            <ClerkButtonRow
              label={gt`Copy trace ID`}
              onPress={() => {
                copyTextWithHaptic(errorTraceId, { target: "connection-trace-id" });
              }}
            />
          ) : null}
        </>
      ) : isInitialLoad ? (
        <View className="flex-row items-center gap-3 px-6 py-4">
          <AppActivityIndicator colorClassName={"accent-clerk-foreground-muted"} size="small" />
          <Text className="text-base text-clerk-foreground-muted">
            <T>Loading environments</T>
          </Text>
        </View>
      ) : environments.length > 0 ? (
        environments.map((environment) => (
          <ClerkRow
            key={environment.environmentId}
            title={environment.label}
            subtitle={`${linkedAtLabel(environment.linkedAt, locale, m)} · ${endpointLabel(environment, m)}`}
            accessory={
              deregisteringEnvironmentId === environment.environmentId ? (
                <AppActivityIndicator
                  colorClassName={"accent-clerk-foreground-muted"}
                  size="small"
                />
              ) : (
                <View pointerEvents={deregisteringEnvironmentId === null ? "auto" : "none"}>
                  <Menu
                    actions={environmentMenuActions}
                    isAnchoredToRight
                    onPressAction={() => {
                      const accountId = environmentsState.accountId;
                      if (accountId === null) return;
                      confirmDeregister(
                        environment,
                        () => void handleDeregister(environment, accountId),
                      );
                    }}
                  >
                    <Pressable
                      accessibilityLabel={gt`Actions for ${{ environment: environment.label }}`}
                      accessibilityRole="button"
                      disabled={deregisteringEnvironmentId !== null}
                      className="size-[30px] items-center justify-center active:opacity-60 disabled:opacity-50"
                    >
                      <View className="rotate-90">
                        <SymbolView
                          name="ellipsis"
                          size={18}
                          tintColorClassName={"accent-clerk-foreground-muted"}
                          type="monochrome"
                        />
                      </View>
                    </Pressable>
                  </Menu>
                </View>
              )
            }
          />
        ))
      ) : (
        <ClerkRow
          title={gt`No servers registered`}
          subtitle={gt`Link a server from its local Settings to reach it through ${{ product: "T3 Connect" }}.`}
        />
      )}

      <Text className="px-6 pt-6 text-xs leading-normal text-clerk-foreground-muted">
        <T>Connections on this device are managed in Settings.</T>
      </Text>
    </ScrollView>
  );
}

function ClerkSectionHeader(props: { readonly children: string }) {
  return (
    <Text className="min-h-4 border-b border-clerk-border px-6 pt-8 pb-4 text-xs font-medium tracking-[0.3px] text-clerk-foreground-muted uppercase">
      {props.children}
    </Text>
  );
}

function ClerkRow(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly accessory?: ReactNode;
}) {
  return (
    <View
      collapsable={false}
      className="flex-row items-center gap-3 border-b border-clerk-border px-6 py-4"
    >
      <View className="min-w-0 flex-1 gap-0.5">
        <Text className="min-h-[22px] text-base text-clerk-foreground" numberOfLines={1}>
          {props.title}
        </Text>
        <Text className="min-h-5 text-sm text-clerk-foreground-muted" numberOfLines={2}>
          {props.subtitle}
        </Text>
      </View>
      {props.accessory}
    </View>
  );
}

function ClerkButtonRow(props: { readonly label: string; readonly onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={props.onPress}
      className="border-b border-clerk-border px-6 py-4 active:opacity-60"
    >
      <Text className="text-base font-semibold text-clerk-foreground">{props.label}</Text>
    </Pressable>
  );
}
