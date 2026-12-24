import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage, findErrorTraceId } from "@t3tools/client-runtime/errors";
import {
  connectMachineAccess,
  connectMachineNetworks,
  connectTunnelCap,
  hostRequestObservedLabel,
  managedRelaySessionAtom,
  readManagedRelaySnapshotState,
  tunnelOffMessage,
  tunnelsToFree,
  verifiedHostRequestCode,
  type HostRequestDecision,
} from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  RelayClientEnvironmentRecord,
  RelayHostRequest,
  RelayT3ChatLinkResponse,
} from "@t3tools/contracts/relay";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { type ReactNode, useRef, useState } from "react";
import { renderRoot, Text, View, ViewController } from "nitro-ui-renderer";

import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { copyText } from "../../platform/native.ts";
import { formatRelativeTimeSentence, requestedAgo } from "@t3tools/client-runtime/relative-time";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import {
  decideManagedRelayHostRequestCommand,
  deregisterRelayEnvironment,
  useManagedRelayHostRequests,
  managedRelayQueries,
  presentCloudAccount,
  relayEnvironmentDiscovery,
  switchEnvironmentTunnelCommand,
} from "../../state/cloud.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession } from "../../state/server.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { useTheme } from "../../ui/theme.ts";
import { requestConnectOnboarding } from "./connectOnboarding.ts";
import { Switch } from "../../ui/Switch.tsx";
import { chooseOption, confirmAlert, showAlert } from "../../ui/uikit.ts";

const linkedAtFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

function linkedAtLabel(value: string, resolve: MessageResolver): string {
  const linkedAt = new Date(value);
  return Number.isNaN(linkedAt.getTime())
    ? resolve(msg("Link date unavailable"))
    : resolve(msg`Linked ${{ date: linkedAtFormatter.format(linkedAt) }}`);
}

/** "Linked Dec 1 · LAN, Tailscale": how devices reach the machine besides its tunnel. */
function machineDetails(
  environment: RelayClientEnvironmentRecord,
  resolve: MessageResolver,
): string {
  const networks = connectMachineNetworks(environment);
  return [
    linkedAtLabel(environment.linkedAt, resolve),
    ...(connectMachineAccess(environment) === "none"
      ? [resolve(msg("Activity publishing only"))]
      : networks.length > 0
        ? [networks.join(", ")]
        : []),
  ].join(" · ");
}

const EMPTY_T3CHAT_LINK_ATOM = Atom.make(AsyncResult.initial<RelayT3ChatLinkResponse>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:managed-relay:t3chat-link:none"),
);

/** The account's tunnel limit, or null until it loads. */
function useConnectTunnelLimit(accountId: string | null): number | null {
  const link = readManagedRelaySnapshotState(
    useAtomValue(
      accountId === null ? EMPTY_T3CHAT_LINK_ATOM : managedRelayQueries.t3ChatLinkAtom(accountId),
    ),
  ).data;
  return link === null ? null : connectTunnelCap(link).limit;
}

const EMPTY_ENVIRONMENTS_ATOM = Atom.make(
  AsyncResult.success<ReadonlyArray<RelayClientEnvironmentRecord>>([]),
).pipe(Atom.keepAlive, Atom.withLabel("nitro:managed-relay:environments:none"));

function useManagedRelayEnvironments() {
  const accountId = useAtomValue(managedRelaySessionAtom)?.accountId ?? null;
  const result = useAtomValue(
    accountId === null ? EMPTY_ENVIRONMENTS_ATOM : managedRelayQueries.environmentsAtom(accountId),
  );
  return {
    ...readManagedRelaySnapshotState(result),
    accountId,
    refresh: () => {
      if (accountId !== null) managedRelayQueries.refreshEnvironments(appAtomRegistry, accountId);
    },
  };
}

export const accountSheetOpenAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:t3-connect:account-sheet-open"),
);

/** apps/mobile's HostRequestsSection. Mounted only while the sheet is open, since it polls. */
function HostRequestRows() {
  const theme = useTheme();
  const typography = useAppearanceTypography();
  const m = useMessages();
  const now = useNowMinuteMs();
  const requests = useManagedRelayHostRequests();
  const [pendingId, setPendingId] = useState<string | null>(null);

  const list = requests.data ?? [];
  if (list.length === 0 && requests.error === null) return null;

  const run = async (request: RelayHostRequest, decision: HostRequestDecision) => {
    if (requests.accountId === null || pendingId !== null) return;
    setPendingId(request.requestId);
    const result = await runAtomCommand(appAtomRegistry, decideManagedRelayHostRequestCommand, {
      accountId: requests.accountId,
      request,
      decision,
    });
    setPendingId(null);
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const cause = squashAtomCommandFailure(result);
    await showAlert(
      decision === "approve"
        ? mNow(msg("Could not add machine"))
        : mNow(msg("Could not reject machine")),
      cause instanceof Error
        ? (errorDisplayMessage(cause) ?? cause.message)
        : mNow(msg("Try again in a moment.")),
      [{ title: mNow(msg("OK")), style: "cancel" }],
    );
  };

  const muted = (key: string, text: string, color = theme.clerkForegroundMuted) => (
    <Text key={key} fontSize={14} color={color} numberOfLines={0}>
      {text}
    </Text>
  );
  const action = (key: string, label: string, onPress: () => void, primary = false) => (
    <Pressable
      key={key}
      onPress={onPress}
      layout={{ minHeight: 44, minWidth: 44, justifyContent: "center", alignItems: "center" }}
      style={{ opacity: pendingId === null ? 1 : 0.5 }}
    >
      <Text
        fontSize={16}
        fontWeight={primary ? "semibold" : "regular"}
        color={primary ? theme.clerkForeground : theme.clerkForegroundMuted}
      >
        {label}
      </Text>
    </Pressable>
  );

  return (
    <View key="host-requests">
      <Text
        fontSize={12}
        fontWeight="medium"
        color={theme.clerkForegroundMuted}
        layout={{ paddingLeft: 24, paddingRight: 24, paddingTop: 32, paddingBottom: 16 }}
      >
        {m(msg("Machines waiting to join")).toUpperCase()}
      </Text>
      <View layout={{ height: 1 }} style={{ background: theme.clerkBorder }} />
      {requests.error !== null ? (
        <ClerkCell key="host-requests-error">
          <View layout={{ flex: 1 }}>{muted("error", requests.error, theme.danger)}</View>
          {action("retry", m(msg("Retry")), requests.refresh, true)}
        </ClerkCell>
      ) : null}
      {list.map((request) => {
        const code = verifiedHostRequestCode(request);
        const observed = hostRequestObservedLabel(request);
        const { hostName, platform, arch, version } = request.reported;
        const requested = formatRelativeTimeSentence(request.createdAt, requestedAgo, m, now);
        return (
          <ClerkCell key={request.requestId}>
            <View layout={{ flex: 1, gap: 4 }}>
              <Text
                fontSize={16}
                color={theme.clerkForeground}
                numberOfLines={1}
                iosRenderer="label"
              >
                {hostName}
              </Text>
              {muted(
                "reported",
                m(
                  msg`Reported: ${{ platform }} ${{ arch }}, ${{ product: "T3 Code" }} ${{ version }}`,
                ),
              )}
              {observed ? muted("observed", m(msg`Seen from ${{ observed }}`)) : null}
              {requested ? muted("age", requested) : null}
              {code ? (
                <>
                  <Text
                    key="code"
                    fontSize={16}
                    color={theme.clerkForeground}
                    {...(typography.monoFont === undefined ? {} : { font: typography.monoFont })}
                  >
                    {code}
                  </Text>
                  {muted(
                    "hint",
                    request.status === "pending"
                      ? m(msg("Add it only if the machine shows this code."))
                      : m(msg("Waiting for the machine to connect")),
                  )}
                </>
              ) : (
                muted(
                  "mismatch",
                  m(msg("This request's key does not match. Reject it.")),
                  theme.danger,
                )
              )}
              <View layout={{ flexDirection: "row", justifyContent: "flex-end", gap: 24 }}>
                {pendingId === request.requestId ? (
                  muted("working", m(msg("Working…")))
                ) : (
                  <>
                    {action("reject", m(msg("Reject")), () => void run(request, "reject"))}
                    {request.status === "pending" && code
                      ? action(
                          "approve",
                          m(msg("Add machine")),
                          () => void run(request, "approve"),
                          true,
                        )
                      : null}
                  </>
                )}
              </View>
            </View>
          </ClerkCell>
        );
      })}
    </View>
  );
}

/** apps/mobile's T3ConnectProfilePage: the account's registered servers, inside Clerk's profile. */
function T3ConnectProfilePage() {
  const theme = useTheme();
  const m = useMessages();
  const environmentsState = useManagedRelayEnvironments();
  const sheetOpen = useAtomValue(accountSheetOpenAtom);
  const [deregisteringId, setDeregisteringId] = useState<EnvironmentId | null>(null);
  const [switchingId, setSwitchingId] = useState<EnvironmentId | null>(null);
  const tunnelLimit = useConnectTunnelLimit(environmentsState.accountId);
  const pending = useRef(false);
  // Hide cached rows by linkedAt until refresh; re-linking changes linkedAt and restores them.
  const [removed, setRemoved] = useState<{
    readonly accountId: string | null;
    readonly linkedAtById: ReadonlyMap<EnvironmentId, string>;
  }>({ accountId: null, linkedAtById: new Map() });

  const deregister = async (environment: RelayClientEnvironmentRecord) => {
    const accountId = environmentsState.accountId;
    if (accountId === null || pending.current) return;
    pending.current = true;
    setDeregisteringId(environment.environmentId);
    const result = await runAtomCommand(appAtomRegistry, deregisterRelayEnvironment, {
      accountId,
      environmentId: environment.environmentId,
    });
    pending.current = false;
    setDeregisteringId(null);
    if (result._tag === "Success") {
      setRemoved((current) => {
        const linkedAtById = new Map(current.accountId === accountId ? current.linkedAtById : []);
        linkedAtById.set(environment.environmentId, environment.linkedAt);
        return { accountId, linkedAtById };
      });
      environmentsState.refresh();
      void runAtomCommand(
        appAtomRegistry,
        relayEnvironmentDiscovery.refreshAfterMutation,
        undefined,
      );
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const cause = squashAtomCommandFailure(result);
    const message =
      cause instanceof Error
        ? (errorDisplayMessage(cause) ?? cause.message)
        : mNow(msg("Could not deregister the server."));
    const traceId = findErrorTraceId(cause);
    const ok = { title: mNow(msg("OK")), style: "cancel" as const };
    const choice = await showAlert(
      mNow(msg("Could not deregister server")),
      traceId
        ? mNow(msg`${{ message }}

Trace ID: ${{ traceId }}`)
        : message,
      traceId ? [{ title: mNow(msg("Copy trace ID")) }, ok] : [ok],
    );
    if (traceId && choice === 0) copyText(traceId);
  };

  const alertOk = (title: string, message: string) =>
    showAlert(title, message, [{ title: mNow(msg("OK")), style: "cancel" }]);

  const runTunnelSwitch = async (
    environment: RelayClientEnvironmentRecord,
    enabled: boolean,
    insteadOf?: EnvironmentId,
  ): Promise<void> => {
    const accountId = environmentsState.accountId;
    if (accountId === null || pending.current) return;
    pending.current = true;
    setSwitchingId(environment.environmentId);
    const result = await runAtomCommand(appAtomRegistry, switchEnvironmentTunnelCommand, {
      accountId,
      environmentId: environment.environmentId,
      enabled,
      ...(insteadOf === undefined ? {} : { insteadOf }),
    });
    pending.current = false;
    setSwitchingId(null);
    environmentsState.refresh();
    void runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refreshAfterMutation, undefined);
    if (result._tag === "Success") {
      if (result.value._tag === "Switched") return;
      const { limit } = result.value;
      const candidates = tunnelsToFree(environments, environment.environmentId);
      if (candidates.length === 0) {
        await alertOk(
          mNow(msg`All ${{ limit }} tunnels are in use`),
          mNow(
            msg`The machines using them need a ${{ product: "T3 Code" }} update before they can work without a tunnel.`,
          ),
        );
        return;
      }
      const index = await chooseOption(
        mNow(
          msg`All ${{ limit }} tunnels are in use. Turn one off for ${{ machine: environment.label }}?`,
        ),
        candidates.map((candidate) => ({
          title: mNow(msg`Turn off ${{ machine: candidate.label }}`),
          selected: false,
        })),
      );
      const picked = candidates[index];
      if (picked !== undefined) await runTunnelSwitch(environment, true, picked.environmentId);
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    const cause = squashAtomCommandFailure(result);
    await alertOk(
      enabled
        ? mNow(msg("Could not turn on the tunnel"))
        : mNow(msg("Could not turn off the tunnel")),
      cause instanceof Error
        ? (errorDisplayMessage(cause) ?? cause.message)
        : mNow(msg("Try again in a moment.")),
    );
  };

  const toggleTunnel = async (environment: RelayClientEnvironmentRecord, enabled: boolean) => {
    const machine = environment.label;
    if (!enabled && !environment.directAccess) {
      await alertOk(
        mNow(msg`Update ${{ product: "T3 Code" }} first`),
        mNow(msg`The version on ${{ machine }} only accepts devices through a tunnel.`),
      );
      return;
    }
    if (enabled) {
      // Only the machine can start its tunnel, so this device has to be connected to it.
      const phase = appAtomRegistry.get(
        environmentPresentations.connectionPhaseAtom(environment.environmentId),
      );
      if (phase !== "connected") {
        await alertOk(
          mNow(msg`Connect to ${{ machine }} first`),
          mNow(
            msg(
              "Only the machine can start its tunnel, so this device has to reach it over LAN or Tailscale.",
            ),
          ),
        );
        return;
      }
      await runTunnelSwitch(environment, true);
      return;
    }
    const confirmed = await confirmAlert({
      title: mNow(msg`Turn off the tunnel for ${{ machine }}?`),
      message: tunnelOffMessage(
        appAtomRegistry.get(
          environmentSession.preparedConnectionValueAtom(environment.environmentId),
        ),
        mNow,
      ),
      confirmTitle: mNow(msg("Turn off tunnel")),
    });
    if (confirmed) await runTunnelSwitch(environment, false);
  };

  const openActions = async (environment: RelayClientEnvironmentRecord) => {
    if (deregisteringId !== null) return;
    const index = await chooseOption(environment.label, [
      { title: mNow(msg("Deregister")), selected: false },
    ]);
    if (index !== 0) return;
    const confirmed = await confirmAlert({
      title: mNow(msg("Deregister server?")),
      message: mNow(
        msg`“${{ environment: environment.label }}” will be removed from this account. ${{ product: "T3 Connect" }} access will be revoked and any tunnel will be removed. Local connections on your devices are not changed.`,
      ),
      confirmTitle: mNow(msg("Deregister")),
      destructive: true,
    });
    if (confirmed) void deregister(environment);
  };

  const removedLinkedAt =
    removed.accountId === environmentsState.accountId
      ? removed.linkedAtById
      : new Map<EnvironmentId, string>();
  const environments = (environmentsState.data ?? []).filter(
    (environment) => removedLinkedAt.get(environment.environmentId) !== environment.linkedAt,
  );
  const initialLoad =
    environmentsState.accountId === null ||
    (environmentsState.data === null && environmentsState.error === null);
  const errorTraceId = environmentsState.errorTraceId;

  const rows: ReactNode[] = [];
  if (environmentsState.error !== null) {
    rows.push(
      <ClerkRow
        key="error"
        title={m(msg`Could not load ${{ product: "T3 Connect" }} environments`)}
        subtitle={environmentsState.error}
      />,
    );
    if (errorTraceId !== null) {
      rows.push(
        <Pressable key="trace" onPress={() => copyText(errorTraceId)}>
          <ClerkCell>
            <Text fontSize={16} fontWeight="semibold" color={theme.clerkForeground}>
              {m(msg("Copy trace ID"))}
            </Text>
          </ClerkCell>
        </Pressable>,
      );
    }
  } else if (initialLoad) {
    rows.push(
      <ClerkCell key="loading">
        <Text fontSize={16} color={theme.clerkForegroundMuted}>
          {m(msg("Loading environments"))}
        </Text>
      </ClerkCell>,
    );
  } else if (environments.length === 0) {
    rows.push(
      <ClerkRow
        key="empty"
        title={m(msg("No servers registered"))}
        subtitle={m(
          msg`Link a server from its local Settings to reach it through ${{ product: "T3 Connect" }}.`,
        )}
      />,
    );
  } else {
    const used = environments.filter((environment) => environment.tunnelActive).length;
    rows.push(
      <ClerkCell key="tunnel-usage">
        <Text fontSize={14} color={theme.clerkForegroundMuted} numberOfLines={0}>
          {tunnelLimit === null
            ? m(msg("Turn on a server's tunnel to reach it from anywhere."))
            : m(
                msg`Turn on a server's tunnel to reach it from anywhere. ${{ used }} of ${{ limit: tunnelLimit }} tunnels in use.`,
              )}
        </Text>
      </ClerkCell>,
    );
    for (const environment of environments) {
      const busy = deregisteringId === environment.environmentId;
      const switching = switchingId === environment.environmentId;
      const access = connectMachineAccess(environment);
      rows.push(
        <ClerkRow
          key={environment.environmentId}
          title={environment.label}
          subtitle={machineDetails(environment, m)}
          accessory={
            busy ? (
              <Text fontSize={14} color={theme.clerkForegroundMuted}>
                {m(msg("Deregistering…"))}
              </Text>
            ) : (
              <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                {access === "none" ? null : (
                  <Switch
                    key="tunnel"
                    accessibilityTitle={m(msg`Tunnel for ${{ machine: environment.label }}`)}
                    value={access === "tunnel"}
                    disabled={switching || switchingId !== null}
                    onChange={(enabled) => void toggleTunnel(environment, enabled)}
                  />
                )}
                <Pressable
                  key="actions"
                  onPress={() => void openActions(environment)}
                  layout={{ width: 30, height: 30, alignItems: "center", justifyContent: "center" }}
                  style={{ opacity: deregisteringId === null ? 1 : 0.5 }}
                >
                  <Icon name="ellipsis" size={18} color={theme.clerkForegroundMuted} />
                </Pressable>
              </View>
            )
          }
        />,
      );
    }
  }

  return (
    <ScrollPage
      paddingBottom={32}
      background={theme.clerkPage}
      refreshControl={{
        refreshing: environmentsState.isPending && environmentsState.data !== null,
        onRefresh: () => {
          environmentsState.refresh();
          if (environmentsState.accountId !== null) {
            managedRelayQueries.refreshHostRequests(appAtomRegistry, environmentsState.accountId);
          }
        },
      }}
    >
      {sheetOpen ? <HostRequestRows key="host-requests" /> : null}
      <View key="header">
        <Text
          fontSize={12}
          fontWeight="medium"
          color={theme.clerkForegroundMuted}
          layout={{ paddingLeft: 24, paddingRight: 24, paddingTop: 32, paddingBottom: 16 }}
        >
          {m(msg("Registered servers")).toUpperCase()}
        </Text>
        <View layout={{ height: 1 }} style={{ background: theme.clerkBorder }} />
      </View>
      {rows}
      <Text
        key="footer"
        fontSize={12}
        lineHeight={18}
        color={theme.clerkForegroundMuted}
        numberOfLines={0}
        layout={{ paddingLeft: 24, paddingRight: 24, paddingTop: 24 }}
      >
        {m(msg("Connections on this device are managed in Settings."))}
      </Text>
    </ScrollPage>
  );
}

function ClerkCell(props: { readonly children: ReactNode }) {
  const theme = useTheme();
  return (
    <View>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          gap: 12,
          paddingLeft: 24,
          paddingRight: 24,
          paddingTop: 16,
          paddingBottom: 16,
        }}
      >
        {props.children}
      </View>
      <View layout={{ height: 1 }} style={{ background: theme.clerkBorder }} />
    </View>
  );
}

function ClerkRow(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly accessory?: ReactNode;
}) {
  const theme = useTheme();
  return (
    <ClerkCell>
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={16} color={theme.clerkForeground} numberOfLines={1} iosRenderer="label">
          {props.title}
        </Text>
        <Text fontSize={14} color={theme.clerkForegroundMuted} numberOfLines={2}>
          {props.subtitle}
        </Text>
      </View>
      {props.accessory}
    </ClerkCell>
  );
}

let connectPage: ViewController | undefined;

/** Opens apps/mobile's T3 Account sheet. The T3 Connect page's React root is made once and reused. */
export function openAccount(): void {
  if (connectPage === undefined) {
    connectPage = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <T3ConnectProfilePage />
      </RegistryContext.Provider>,
      connectPage,
    );
  }
  const accountId = appAtomRegistry.get(managedRelaySessionAtom)?.accountId ?? null;
  if (accountId !== null) {
    managedRelayQueries.refreshHostRequests(appAtomRegistry, accountId);
    managedRelayQueries.refreshEnvironments(appAtomRegistry, accountId);
  }
  appAtomRegistry.set(accountSheetOpenAtom, true);
  void presentCloudAccount(
    connectPage,
    (signedInAccountId) => {
      void requestConnectOnboarding(signedInAccountId).catch(() => undefined);
    },
    () => {
      appAtomRegistry.set(accountSheetOpenAtom, false);
    },
  ).catch(() => {
    appAtomRegistry.set(accountSheetOpenAtom, false);
  });
}
