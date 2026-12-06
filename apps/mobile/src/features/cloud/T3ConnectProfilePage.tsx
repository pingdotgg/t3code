import { errorDisplayMessage, findErrorTraceId } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { MenuAction } from "@react-native-menu/menu";
import type { EnvironmentId } from "@t3tools/contracts";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { type ReactNode, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { m, type MessageResolver } from "../../i18n/messages";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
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
  const title = m(msg("Deregister server?"));
  const message = m(
    msg`“${{ environment: environment.label }}” will be removed from this account. ${{ product: "T3 Connect" }} access will be revoked, any managed tunnel will be removed, and a host space will become available. Local connections on your devices are not changed.`,
  );
  Dialog.confirm({
    title,
    message,
    confirmText: m(msg("Deregister")),
    destructive: true,
    onConfirm,
  });
}

export function T3ConnectServersSection(props: {
  readonly environmentsState: ReturnType<typeof useManagedRelayEnvironments>;
}) {
  const gt = useGT();
  const resolveMessage = useMessages();
  const locale = useFormattingLocale();
  const { environmentsState } = props;
  const deregisterEnvironment = useAtomCommand(deregisterManagedRelayEnvironmentCommand, {
    reportFailure: false,
  });
  const refreshRelayEnvironments = useAtomCommand(relayEnvironmentDiscovery.refreshAfterMutation, {
    reportFailure: false,
  });
  const [deregisteringEnvironmentId, setDeregisteringEnvironmentId] =
    useState<EnvironmentId | null>(null);
  const mutationPendingRef = useRef(false);
  // Hide cached rows by linkedAt until refresh; re-linking changes linkedAt and restores visibility.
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

    if (result._tag === "Success") {
      setRemovedEnvironments((current) => {
        const linkedAtById = new Map(current.accountId === accountId ? current.linkedAtById : []);
        linkedAtById.set(environment.environmentId, environment.linkedAt);
        return { accountId, linkedAtById };
      });
      environmentsState.refresh();
      void refreshRelayEnvironments();
      return;
    }
    if (isAtomCommandInterrupted(result)) return;

    const cause = squashAtomCommandFailure(result);
    const message =
      cause instanceof Error
        ? (errorDisplayMessage(cause, resolveMessage) ?? cause.message)
        : gt`Could not deregister the server.`;
    const traceId = findErrorTraceId(cause);
    console.error("[t3-connect] Could not deregister environment", {
      environmentId: environment.environmentId,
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

  const removedEnvironmentLinkedAt =
    removedEnvironments.accountId === environmentsState.accountId
      ? removedEnvironments.linkedAtById
      : new Map<EnvironmentId, string>();
  const environments = (environmentsState.data ?? []).filter(
    (environment) =>
      removedEnvironmentLinkedAt.get(environment.environmentId) !== environment.linkedAt,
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
    <View collapsable={false} className="gap-2">
      <View className="flex-row items-center justify-between gap-3">
        <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
          {gt`Registered servers`}
        </Text>
        {environments.length > 0 ? (
          <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
            {String(environments.length)}
          </Text>
        ) : null}
      </View>

      {environmentsState.error ? (
        <View collapsable={false} className="gap-2 py-2">
          <Text className="text-base font-t3-medium text-foreground">
            {gt`Could not load ${{ product: "T3 Connect" }} environments`}
          </Text>
          <Text className="text-sm leading-normal text-foreground-muted">
            {environmentsState.error}
          </Text>
          {errorTraceId ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                copyTextWithHaptic(errorTraceId, { target: "connection-trace-id" });
              }}
              className="self-start py-1 active:opacity-60"
            >
              <Text className="text-sm font-t3-medium text-primary-text">{gt`Copy trace ID`}</Text>
            </Pressable>
          ) : null}
        </View>
      ) : isInitialLoad ? (
        <View className="flex-row items-center gap-2.5 py-3">
          <AppActivityIndicator colorClassName="accent-foreground-muted" size="small" />
          <Text className="text-sm text-foreground-muted">
            <T>Loading environments</T>
          </Text>
        </View>
      ) : environments.length > 0 ? (
        <View collapsable={false}>
          {environments.map((environment, index) => {
            const isTunnel = environment.endpoint.providerKind === "cloudflare_tunnel";
            return (
              <ServerRow
                key={environment.environmentId}
                title={environment.label}
                subtitle={linkedAtLabel(environment.linkedAt, locale, resolveMessage)}
                statusLabel={endpointLabel(environment, resolveMessage)}
                statusTone={isTunnel ? "success" : "muted"}
                isLast={index === environments.length - 1}
                accessory={
                  deregisteringEnvironmentId === environment.environmentId ? (
                    <View className="size-11 items-center justify-center">
                      <AppActivityIndicator colorClassName="accent-foreground-muted" size="small" />
                    </View>
                  ) : (
                    <View pointerEvents={deregisteringEnvironmentId === null ? "auto" : "none"}>
                      <Menu
                        actions={environmentMenuActions}
                        isAnchoredToRight
                        onPressAction={() =>
                          confirmDeregister(environment, () => void handleDeregister(environment))
                        }
                      >
                        <Pressable
                          accessibilityLabel={gt`Actions for ${{ environment: environment.label }}`}
                          accessibilityRole="button"
                          disabled={deregisteringEnvironmentId !== null}
                          className="size-11 items-center justify-center active:opacity-60 disabled:opacity-50"
                        >
                          <View className="rotate-90">
                            <SymbolView
                              name="ellipsis"
                              size={18}
                              tintColorClassName="accent-foreground-muted"
                              type="monochrome"
                            />
                          </View>
                        </Pressable>
                      </Menu>
                    </View>
                  )
                }
              />
            );
          })}
        </View>
      ) : (
        <View collapsable={false} className="gap-1 py-2">
          <Text className="text-base font-t3-medium text-foreground">
            {gt`No servers registered`}
          </Text>
          <Text className="text-sm leading-normal text-foreground-muted">
            {gt`Link a server from its local Settings to reach it through ${{ product: "T3 Connect" }}.`}
          </Text>
        </View>
      )}

      <Text textRole="footnote" className="pt-1 text-foreground-muted">
        {gt`Connections on this device are managed in Settings.`}
      </Text>
    </View>
  );
}

export function T3ConnectProfilePage() {
  const environmentsState = useManagedRelayEnvironments();
  const hostRequests = useManagedRelayHostRequests();
  return (
    <ScrollView
      className="flex-1 bg-sheet"
      contentContainerClassName="gap-5 px-5 pt-4 pb-10"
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
      <T3ConnectServersSection environmentsState={environmentsState} />
    </ScrollView>
  );
}

function ServerRow(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly statusLabel: string;
  readonly statusTone: "success" | "muted";
  readonly isLast: boolean;
  readonly accessory?: ReactNode;
}) {
  return (
    <View collapsable={false}>
      <View collapsable={false} className="flex-row items-center gap-3 py-3">
        <View className="min-w-0 flex-1 gap-1">
          <Text className="text-base font-t3-medium text-foreground" numberOfLines={1}>
            {props.title}
          </Text>
          <View className="flex-row flex-wrap items-center gap-1.5">
            <View
              className={
                props.statusTone === "success"
                  ? "size-1.5 rounded-full bg-adaptive-emerald-600-400"
                  : "size-1.5 rounded-full bg-foreground-muted"
              }
            />
            <Text className="text-xs text-foreground-muted" numberOfLines={1}>
              {props.statusLabel}
            </Text>
            <Text className="text-xs text-foreground-muted">·</Text>
            <Text className="text-xs text-foreground-muted" numberOfLines={1}>
              {props.subtitle}
            </Text>
          </View>
        </View>
        {props.accessory}
      </View>
      {!props.isLast ? <View className="h-px bg-border/60" /> : null}
    </View>
  );
}
