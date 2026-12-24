import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  connectMachineAccess,
  connectMachineNetworks,
  tunnelOffMessage,
  tunnelsToFree,
} from "@t3tools/client-runtime/relay";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { findErrorTraceId } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { MenuAction } from "@react-native-menu/menu";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { type ReactNode, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { RefreshControl } from "../../components/ui/RefreshControl";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import type { MessageResolver } from "../../i18n/messages";
import { copyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { relayEnvironmentDiscovery } from "../../state/relay";
import { environmentSession } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { HostRequestsSection } from "./HostRequestsSection";
import {
  deregisterManagedRelayEnvironmentCommand,
  switchEnvironmentTunnelCommand,
  useConnectTunnelLimit,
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

/** "Linked Dec 1 · LAN, Tailscale": how devices reach the machine besides its tunnel. */
function machineDetails(
  environment: RelayClientEnvironmentRecord,
  locale: string,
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

function confirmDeregister(
  m: MessageResolver,
  environment: RelayClientEnvironmentRecord,
  onConfirm: () => void,
) {
  const title = m(msg("Deregister server?"));
  const message = m(
    msg`“${{ environment: environment.label }}” will be removed from this account. ${{ product: "T3 Connect" }} access will be revoked and any tunnel will be removed. Local connections on your devices are not changed.`,
  );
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
  const switchTunnel = useAtomCommand(switchEnvironmentTunnelCommand, { reportFailure: false });
  const tunnelLimit = useConnectTunnelLimit();
  const [switchingEnvironmentId, setSwitchingEnvironmentId] = useState<EnvironmentId | null>(null);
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
        ? (errorDisplayMessage(cause, m) ?? cause.message)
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

  const runTunnelSwitch = async (
    environment: RelayClientEnvironmentRecord,
    enabled: boolean,
    insteadOf?: EnvironmentId,
  ) => {
    const accountId = environmentsState.accountId;
    if (!accountId || mutationPendingRef.current) return;
    mutationPendingRef.current = true;
    setSwitchingEnvironmentId(environment.environmentId);
    const result = await switchTunnel({
      accountId,
      environmentId: environment.environmentId,
      enabled,
      ...(insteadOf === undefined ? {} : { insteadOf }),
    });
    mutationPendingRef.current = false;
    setSwitchingEnvironmentId(null);
    environmentsState.refresh();
    void refreshRelayEnvironments();
    if (result._tag === "Success") {
      if (result.value._tag === "Switched") return;
      const candidates = tunnelsToFree(environments, environment.environmentId);
      if (candidates.length === 0) {
        Dialog.alert(
          gt`All ${{ limit: result.value.limit }} tunnels are in use`,
          gt`The machines using them need a ${{ product: "T3 Code" }} update before they can work without a tunnel.`,
        );
        return;
      }
      void Dialog.choose(
        gt`All ${{ limit: result.value.limit }} tunnels are in use. Turn one off for ${{ machine: environment.label }}?`,
        candidates.map((candidate) => ({
          text: gt`Turn off ${{ machine: candidate.label }}`,
          onPress: () => void runTunnelSwitch(environment, true, candidate.environmentId),
        })),
      );
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const cause = squashAtomCommandFailure(result);
    Dialog.alert(
      enabled ? gt`Could not turn on the tunnel` : gt`Could not turn off the tunnel`,
      cause instanceof Error
        ? (errorDisplayMessage(cause, m) ?? cause.message)
        : gt`Try again in a moment.`,
    );
  };

  const confirmTunnelOff = (environment: RelayClientEnvironmentRecord) =>
    Dialog.confirm({
      title: gt`Turn off the tunnel for ${{ machine: environment.label }}?`,
      message: tunnelOffMessage(
        appAtomRegistry.get(
          environmentSession.preparedConnectionValueAtom(environment.environmentId),
        ),
        m,
      ),
      confirmText: gt`Turn off tunnel`,
      onConfirm: () => void runTunnelSwitch(environment, false),
    });

  const removedEnvironmentLinkedAt =
    removedEnvironments.accountId === environmentsState.accountId
      ? removedEnvironments.linkedAtById
      : new Map<EnvironmentId, string>();
  const environments = (environmentsState.data ?? []).filter(
    (environment) =>
      removedEnvironmentLinkedAt.get(environment.environmentId) !== environment.linkedAt,
  );
  const tunnelsInUse = environments.filter((environment) => environment.tunnelActive).length;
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
      {environments.length > 0 ? (
        <Text className="border-b border-clerk-border px-6 py-3 text-sm text-clerk-foreground-muted">
          {tunnelLimit === null
            ? gt`Turn on a server's tunnel to reach it from anywhere.`
            : gt`Turn on a server's tunnel to reach it from anywhere. ${{ used: tunnelsInUse }} of ${{ limit: tunnelLimit }} tunnels in use.`}
        </Text>
      ) : null}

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
            subtitle={machineDetails(environment, locale, m)}
            accessory={
              deregisteringEnvironmentId === environment.environmentId ||
              switchingEnvironmentId === environment.environmentId ? (
                <AppActivityIndicator
                  colorClassName={"accent-clerk-foreground-muted"}
                  size="small"
                />
              ) : (
                <View
                  className="flex-row items-center gap-2"
                  pointerEvents={
                    deregisteringEnvironmentId === null && switchingEnvironmentId === null
                      ? "auto"
                      : "none"
                  }
                >
                  <TunnelSwitch
                    environment={environment}
                    onTurnOn={() => void runTunnelSwitch(environment, true)}
                    onTurnOff={() => confirmTunnelOff(environment)}
                  />
                  <Menu
                    actions={environmentMenuActions}
                    isAnchoredToRight
                    onPressAction={() =>
                      confirmDeregister(m, environment, () => void handleDeregister(environment))
                    }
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

/** Turning a tunnel on asks the machine, so this device has to be connected to it. */
function TunnelSwitch(props: {
  readonly environment: RelayClientEnvironmentRecord;
  readonly onTurnOn: () => void;
  readonly onTurnOff: () => void;
}) {
  const gt = useGT();
  const { environment } = props;
  const connected =
    useAtomValue(environmentPresentations.connectionPhaseAtom(environment.environmentId)) ===
    "connected";
  const access = connectMachineAccess(environment);
  if (access === "none") return null;
  const machine = environment.label;
  return (
    <ThemedSwitch
      accessibilityLabel={gt`Tunnel for ${{ machine }}`}
      value={access === "tunnel"}
      onValueChange={(enabled) => {
        if (!enabled && !environment.directAccess) {
          Dialog.alert(
            gt`Update ${{ product: "T3 Code" }} first`,
            gt`The version on ${{ machine }} only accepts devices through a tunnel.`,
          );
        } else if (enabled && !connected) {
          Dialog.alert(
            gt`Connect to ${{ machine }} first`,
            gt`Only the machine can start its tunnel, so this device has to reach it over LAN or Tailscale.`,
          );
        } else if (enabled) {
          props.onTurnOn();
        } else {
          props.onTurnOff();
        }
      }}
    />
  );
}

function ClerkSectionHeader(props: { readonly children: string }) {
  return (
    <Text className="min-h-4 border-b border-clerk-border px-6 pt-8 pb-4 text-xs font-medium tracking-[0.3px] text-clerk-foreground-muted">
      {props.children.toUpperCase()}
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
