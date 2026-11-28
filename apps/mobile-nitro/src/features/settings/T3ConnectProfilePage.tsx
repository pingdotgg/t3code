import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage, findErrorTraceId } from "@t3tools/client-runtime/errors";
import {
  managedRelaySessionAtom,
  readManagedRelaySnapshotState,
} from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import type { RelayClientEnvironmentRecord } from "@t3tools/contracts/relay";
import { AsyncResult, Atom } from "effect/reactivity";
import { type ReactNode, useRef, useState } from "react";
import { renderRoot, Text, View, ViewController } from "react-nitro-renderer";

import { copyText } from "../../platform/native.ts";
import {
  deregisterRelayEnvironment,
  managedRelayQueries,
  presentCloudAccount,
  relayEnvironmentDiscovery,
} from "../../state/cloud.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { chooseOption, confirmAlert, showAlert } from "../../ui/uikit.ts";

const linkedAtFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

function linkedAtLabel(value: string): string {
  const linkedAt = new Date(value);
  return Number.isNaN(linkedAt.getTime())
    ? "Link date unavailable"
    : `Linked ${linkedAtFormatter.format(linkedAt)}`;
}

function endpointLabel(environment: RelayClientEnvironmentRecord): string {
  return environment.endpoint.providerKind === "cloudflare_tunnel"
    ? "Managed tunnel"
    : "Activity publishing only";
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

/** apps/mobile's T3ConnectProfilePage: the account's registered servers, inside Clerk's profile. */
function T3ConnectProfilePage() {
  const theme = useTheme();
  const environmentsState = useManagedRelayEnvironments();
  const [deregisteringId, setDeregisteringId] = useState<EnvironmentId | null>(null);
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
        : "Could not deregister the server.";
    const traceId = findErrorTraceId(cause);
    const choice = await showAlert(
      "Could not deregister server",
      traceId ? `${message}\n\nTrace ID: ${traceId}` : message,
      traceId
        ? [{ title: "Copy trace ID" }, { title: "OK", style: "cancel" }]
        : [{ title: "OK", style: "cancel" }],
    );
    if (traceId && choice === 0) copyText(traceId);
  };

  const openActions = async (environment: RelayClientEnvironmentRecord) => {
    if (deregisteringId !== null) return;
    const index = await chooseOption(environment.label, [{ title: "Deregister", selected: false }]);
    if (index !== 0) return;
    const confirmed = await confirmAlert({
      title: "Deregister server?",
      message: `“${environment.label}” will be removed from this account. T3 Connect access will be revoked, any managed tunnel will be removed, and a host space will become available. Local connections on your devices are not changed.`,
      confirmTitle: "Deregister",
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
        title="Could not load T3 Connect environments"
        subtitle={environmentsState.error}
      />,
    );
    if (errorTraceId !== null) {
      rows.push(
        <Pressable key="trace" onPress={() => copyText(errorTraceId)}>
          <ClerkCell>
            <Text fontSize={16} fontWeight="semibold" color={theme.clerkForeground}>
              Copy trace ID
            </Text>
          </ClerkCell>
        </Pressable>,
      );
    }
  } else if (initialLoad) {
    rows.push(
      <ClerkCell key="loading">
        <Text fontSize={16} color={theme.clerkForegroundMuted}>
          Loading environments…
        </Text>
      </ClerkCell>,
    );
  } else if (environments.length === 0) {
    rows.push(
      <ClerkRow
        key="empty"
        title="No servers registered"
        subtitle="Link a server from its local Settings to reach it through T3 Connect."
      />,
    );
  } else {
    for (const environment of environments) {
      const busy = deregisteringId === environment.environmentId;
      rows.push(
        <ClerkRow
          key={environment.environmentId}
          title={environment.label}
          subtitle={`${linkedAtLabel(environment.linkedAt)} · ${endpointLabel(environment)}`}
          accessory={
            busy ? (
              <Text fontSize={14} color={theme.clerkForegroundMuted}>
                Deregistering…
              </Text>
            ) : (
              <Pressable
                onPress={() => void openActions(environment)}
                layout={{ width: 30, height: 30, alignItems: "center", justifyContent: "center" }}
                style={{ opacity: deregisteringId === null ? 1 : 0.5 }}
              >
                <Icon name="ellipsis" size={18} color={theme.clerkForegroundMuted} />
              </Pressable>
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
        onRefresh: environmentsState.refresh,
      }}
    >
      <View key="header">
        <Text
          fontSize={12}
          fontWeight="medium"
          color={theme.clerkForegroundMuted}
          layout={{ paddingLeft: 24, paddingRight: 24, paddingTop: 32, paddingBottom: 16 }}
        >
          REGISTERED SERVERS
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
        Connections on this device are managed in Settings.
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
        <Text fontSize={16} color={theme.clerkForeground} numberOfLines={1}>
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
  void presentCloudAccount(connectPage).catch(() => undefined);
}
