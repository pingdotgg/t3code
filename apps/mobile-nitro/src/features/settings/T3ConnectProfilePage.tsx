import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage, findErrorTraceId } from "@t3tools/client-runtime/errors";
import {
  describeHostRequest,
  managedRelaySessionAtom,
  readManagedRelaySnapshotState,
} from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import type { RelayClientEnvironmentRecord, RelayHostRequest } from "@t3tools/contracts/relay";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { renderRoot, Text, View, ViewController } from "nitro-ui-renderer";

import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
import { currentAppState, onAppStateChange } from "../../platform/deviceSignals.ts";
import { copyText } from "../../platform/native.ts";
import { relativeTime } from "../home/threadRowStatus.ts";
import { useNowMinuteMs } from "../usage/UsageLimits.tsx";
import {
  decideManagedRelayHostRequestCommand,
  deregisterRelayEnvironment,
  useManagedRelayHostRequests,
  managedRelayQueries,
  presentCloudAccount,
  relayEnvironmentDiscovery,
} from "../../state/cloud.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { useTheme } from "../../ui/theme.ts";
import { requestConnectOnboarding } from "./connectOnboarding.ts";
import { chooseOption, confirmAlert, showAlert } from "../../ui/uikit.ts";

const linkedAtFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

function linkedAtLabel(value: string, resolve: MessageResolver): string {
  const linkedAt = new Date(value);
  return Number.isNaN(linkedAt.getTime())
    ? resolve(msg("Link date unavailable"))
    : resolve(msg`Linked ${{ date: linkedAtFormatter.format(linkedAt) }}`);
}

function endpointLabel(
  environment: RelayClientEnvironmentRecord,
  resolve: MessageResolver,
): string {
  return environment.endpoint.providerKind === "cloudflare_tunnel"
    ? resolve(msg("Managed tunnel"))
    : resolve(msg("Activity publishing only"));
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

function observedLabel(request: RelayHostRequest): string | null {
  const observed = request.observed;
  if (!observed) return null;
  const place = [observed.city, observed.country].filter(Boolean).join(", ");
  return [place, observed.asOrganization].filter(Boolean).join(" · ") || null;
}

const VISIBLE_POLL_INTERVAL_MS = 10_000;

const accountSheetOpenAtom = Atom.make(false).pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:t3-connect:account-sheet-open"),
);

/** apps/mobile's HostRequestsSection: machines asking to join, with words and Add/Reject. */
function HostRequestRows() {
  const theme = useTheme();
  const typography = useAppearanceTypography();
  const m = useMessages();
  const now = useNowMinuteMs();
  const requests = useManagedRelayHostRequests();
  const sheetOpen = useAtomValue(accountSheetOpenAtom);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const pending = useRef(false);
  const refreshedLinkedIdsRef = useRef<{
    readonly accountId: string | null;
    readonly ids: Set<string>;
  }>({ accountId: null, ids: new Set() });
  const open = (requests.data ?? []).filter(
    (request) => request.status === "pending" || request.status === "approved",
  );

  useEffect(() => {
    const accountId = requests.accountId;
    if (!sheetOpen || accountId === null) return;
    const refresh = () => {
      managedRelayQueries.refreshHostRequests(appAtomRegistry, accountId);
    };
    const unsubscribe = onAppStateChange((state) => {
      if (state === "active") refresh();
    });
    const interval = setInterval(() => {
      if (currentAppState() === "active") refresh();
    }, VISIBLE_POLL_INTERVAL_MS);
    return () => {
      unsubscribe();
      clearInterval(interval);
    };
  }, [requests.accountId, sheetOpen]);

  useEffect(() => {
    const accountId = requests.accountId;
    if (accountId === null || requests.data === null) {
      if (refreshedLinkedIdsRef.current.accountId !== accountId) {
        refreshedLinkedIdsRef.current = { accountId, ids: new Set() };
      }
      return;
    }
    if (refreshedLinkedIdsRef.current.accountId !== accountId) {
      refreshedLinkedIdsRef.current = { accountId, ids: new Set() };
    }
    const seen = refreshedLinkedIdsRef.current.ids;
    let sawNewLinked = false;
    for (const request of requests.data) {
      if (request.status === "linked" && !seen.has(request.requestId)) {
        seen.add(request.requestId);
        sawNewLinked = true;
      }
    }
    if (sawNewLinked) {
      managedRelayQueries.refreshEnvironments(appAtomRegistry, accountId);
      void runAtomCommand(
        appAtomRegistry,
        relayEnvironmentDiscovery.refreshAfterMutation,
        undefined,
      );
    }
  }, [requests.accountId, requests.data]);

  if (open.length === 0 && requests.error === null) return null;

  const run = async (request: RelayHostRequest, decision: "approve" | "reject") => {
    const accountId = requests.accountId;
    if (accountId === null || pending.current) return;
    pending.current = true;
    setPendingId(request.requestId);
    const result = await runAtomCommand(appAtomRegistry, decideManagedRelayHostRequestCommand, {
      accountId,
      requestId: request.requestId,
      decision,
      hostKeyThumbprint: request.hostKeyThumbprint,
    });
    pending.current = false;
    setPendingId(null);
    if (result._tag === "Success") {
      if (decision === "approve") {
        void runAtomCommand(
          appAtomRegistry,
          relayEnvironmentDiscovery.refreshAfterMutation,
          undefined,
        );
      }
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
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

  const approve = async (request: RelayHostRequest, words: string) => {
    const confirmed = await confirmAlert({
      title: mNow(msg`Add ${{ name: request.reported.hostName }}?`),
      message: mNow(
        msg`Add it only if the machine shows these words: ${{ words }}. Anyone signed in to this account can then control it as the user who ran setup.`,
      ),
      confirmTitle: mNow(msg("Add machine")),
    });
    if (confirmed) void run(request, "approve");
  };

  return (
    <View key="host-requests">
      <Text
        fontSize={12}
        fontWeight="medium"
        color={theme.clerkForegroundMuted}
        layout={{ paddingLeft: 24, paddingRight: 24, paddingTop: 32, paddingBottom: 16 }}
      >
        {m(msg("Machines waiting to join")).toLocaleUpperCase()}
      </Text>
      <View layout={{ height: 1 }} style={{ background: theme.clerkBorder }} />
      {requests.error !== null ? (
        <>
          <ClerkRow
            key="host-requests-error"
            title={m(msg("Could not load pending machines"))}
            subtitle={requests.error}
          />
          <Pressable key="host-requests-retry" onPress={requests.refresh}>
            <ClerkCell>
              <Text fontSize={16} fontWeight="semibold" color={theme.clerkForeground}>
                {m(msg("Retry"))}
              </Text>
            </ClerkCell>
          </Pressable>
          {requests.errorTraceId !== null ? (
            <Pressable
              key="host-requests-trace"
              onPress={() => {
                if (requests.errorTraceId !== null) copyText(requests.errorTraceId);
              }}
            >
              <ClerkCell>
                <Text fontSize={16} fontWeight="semibold" color={theme.clerkForeground}>
                  {m(msg("Copy trace ID"))}
                </Text>
              </ClerkCell>
            </Pressable>
          ) : null}
        </>
      ) : null}
      {open.map((request) => {
        const { words, keyMatches } = describeHostRequest(request);
        const wordText = words.join(" ");
        const observed = observedLabel(request);
        const muted = (text: string, key: string) => (
          <Text key={key} fontSize={14} color={theme.clerkForegroundMuted} numberOfLines={0}>
            {text}
          </Text>
        );
        return (
          <ClerkCell key={request.requestId}>
            <View layout={{ flex: 1, gap: 4 }}>
              <Text fontSize={16} color={theme.clerkForeground} numberOfLines={1}>
                {request.reported.hostName}
              </Text>
              {muted(
                m(
                  msg`Reported by the machine: ${{ platform: request.reported.platform }} ${{ arch: request.reported.arch }} · ${{ product: "T3 Code" }} ${{ version: request.reported.version }}`,
                ),
                "reported",
              )}
              {observed
                ? muted(m(msg`Seen by ${{ product: "T3 Connect" }}: ${{ observed }}`), "observed")
                : null}
              {muted(
                m(
                  msg`Requested ${{ requested: relativeTime(request.createdAt, now, m) }} · last contact ${{ seen: relativeTime(request.lastSeenAt, now, m) }}`,
                ),
                "age",
              )}
              {keyMatches ? (
                <Text
                  fontSize={16}
                  color={theme.clerkForeground}
                  {...(typography.monoFont === undefined ? {} : { font: typography.monoFont })}
                >
                  {wordText}
                </Text>
              ) : (
                <Text key="mismatch" fontSize={14} color={theme.danger} numberOfLines={0}>
                  {m(msg("This request's key does not match its fingerprint. Reject it."))}
                </Text>
              )}
              <View layout={{ flexDirection: "row", justifyContent: "flex-end", gap: 16 }}>
                {pendingId === request.requestId ? (
                  muted(m(msg("Working…")), "working")
                ) : request.status === "approved" ? (
                  <>
                    {muted(m(msg("Waiting for the machine to connect")), "waiting")}
                    <Pressable
                      onPress={() => void run(request, "reject")}
                      style={{ opacity: pendingId === null ? 1 : 0.5 }}
                    >
                      <Text fontSize={16} color={theme.clerkForeground}>
                        {m(msg("Undo"))}
                      </Text>
                    </Pressable>
                  </>
                ) : (
                  <>
                    <Pressable
                      onPress={() => void run(request, "reject")}
                      style={{ opacity: pendingId === null ? 1 : 0.5 }}
                    >
                      <Text fontSize={16} color={theme.clerkForegroundMuted}>
                        {m(msg("Reject"))}
                      </Text>
                    </Pressable>
                    {keyMatches ? (
                      <Pressable
                        onPress={() => void approve(request, wordText)}
                        style={{ opacity: pendingId === null ? 1 : 0.5 }}
                      >
                        <Text fontSize={16} fontWeight="semibold" color={theme.clerkForeground}>
                          {m(msg("Add machine"))}
                        </Text>
                      </Pressable>
                    ) : null}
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
  const hostRequests = useManagedRelayHostRequests();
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

  const openActions = async (environment: RelayClientEnvironmentRecord) => {
    if (deregisteringId !== null) return;
    const index = await chooseOption(environment.label, [
      { title: mNow(msg("Deregister")), selected: false },
    ]);
    if (index !== 0) return;
    const confirmed = await confirmAlert({
      title: mNow(msg("Deregister server?")),
      message: mNow(
        msg`“${{ environment: environment.label }}” will be removed from this account. ${{ product: "T3 Connect" }} access will be revoked, any managed tunnel will be removed, and a host space will become available. Local connections on your devices are not changed.`,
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
    for (const environment of environments) {
      const busy = deregisteringId === environment.environmentId;
      rows.push(
        <ClerkRow
          key={environment.environmentId}
          title={environment.label}
          subtitle={`${linkedAtLabel(environment.linkedAt, m)} · ${endpointLabel(environment, m)}`}
          accessory={
            busy ? (
              <Text fontSize={14} color={theme.clerkForegroundMuted}>
                {m(msg("Deregistering…"))}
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
        onRefresh: () => {
          environmentsState.refresh();
          hostRequests.refresh();
        },
      }}
    >
      <HostRequestRows key="host-requests" />
      <View key="header">
        <Text
          fontSize={12}
          fontWeight="medium"
          color={theme.clerkForegroundMuted}
          layout={{ paddingLeft: 24, paddingRight: 24, paddingTop: 32, paddingBottom: 16 }}
        >
          {m(msg("Registered servers")).toLocaleUpperCase()}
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
