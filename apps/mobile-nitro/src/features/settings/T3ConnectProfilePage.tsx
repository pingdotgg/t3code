import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage, findErrorTraceId } from "@t3tools/client-runtime/errors";
import {
  hostRequestObservedLabel,
  managedRelaySessionAtom,
  readManagedRelaySnapshotState,
  verifiedHostRequestCode,
  type HostRequestDecision,
} from "@t3tools/client-runtime/relay";
import {
  deregisterCleanupOwed,
  deregisterConfirmationText,
  deregisterResultText,
  isDeregisteredResult,
  type ManagedRelayDeregisterResult,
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
import { type ReactNode, useRef, useState } from "react";
import { renderRoot, Text, View, ViewController } from "nitro-ui-renderer";

import { m as mNow, type MessageResolver, useMessages } from "../../i18n/messages.ts";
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

const accountSheetOpenAtom = Atom.make(false).pipe(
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
        {m(msg("Machines waiting to join")).toLocaleUpperCase()}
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
              {muted("age", m(msg`Requested ${{ time: relativeTime(request.createdAt, now, m) }}`))}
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
  const pending = useRef(false);
  // Hides a removed registration until the list refresh lands. A re-add has a new id and shows.
  const [hidden, setHidden] = useState<{
    readonly accountId: string | null;
    readonly ids: ReadonlySet<string>;
  }>({ accountId: null, ids: new Set() });

  const showDeregisterResult = async (
    target: RelayClientEnvironmentRecord,
    accountId: string,
    result: ManagedRelayDeregisterResult,
  ) => {
    if (result.outcome === "removed") return;
    const text = deregisterResultText(result, target);
    const message = mNow(text.description);
    const traceId = "cause" in result ? findErrorTraceId(result.cause) : null;
    if ("cause" in result) {
      console.warn("[t3-connect] Deregistration reply did not arrive", {
        environmentId: target.environmentId,
        outcome: result.outcome,
        traceId,
        cause: result.cause,
      });
    }
    const ok = { title: mNow(msg("OK")), style: "cancel" as const };
    const cleanupOwed = deregisterCleanupOwed(result);
    const choice = await showAlert(
      mNow(text.title),
      traceId
        ? mNow(msg`${{ message }}

Trace ID: ${{ traceId }}`)
        : message,
      cleanupOwed
        ? [{ title: mNow(msg("Retry cleanup")) }, ok]
        : traceId
          ? [{ title: mNow(msg("Copy trace ID")) }, ok]
          : [ok],
    );
    if (choice !== 0) return;
    if (cleanupOwed) void deregister(target, accountId);
    else if (traceId) copyText(traceId);
  };

  // `accountId` is the account the confirmation opened under; a switch since then drops it.
  const deregister = async (target: RelayClientEnvironmentRecord, accountId: string) => {
    if (pending.current) return;
    if (appAtomRegistry.get(managedRelaySessionAtom)?.accountId !== accountId) return;
    pending.current = true;
    setDeregisteringId(target.environmentId);
    const result = await runAtomCommand(appAtomRegistry, deregisterRelayEnvironment, {
      accountId,
      environment: target,
    });
    pending.current = false;
    setDeregisteringId(null);
    // Drop a reply for an account that signed out or switched while it was in flight.
    if (appAtomRegistry.get(managedRelaySessionAtom)?.accountId !== accountId) return;
    if (result._tag === "Success") {
      const { registrationId } = target;
      if (registrationId !== undefined && isDeregisteredResult(result.value)) {
        setHidden((current) => ({
          accountId,
          ids: new Set(current.accountId === accountId ? current.ids : []).add(registrationId),
        }));
      }
      environmentsState.refresh();
      void runAtomCommand(
        appAtomRegistry,
        relayEnvironmentDiscovery.refreshAfterMutation,
        undefined,
      );
      void showDeregisterResult(target, accountId, result.value);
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
    const accountId = environmentsState.accountId;
    if (deregisteringId !== null || accountId === null) return;
    const index = await chooseOption(environment.label, [
      { title: mNow(msg("Deregister")), selected: false },
    ]);
    if (index !== 0) return;
    if (environment.registrationId === undefined) {
      const text = deregisterResultText({ outcome: "unsupported" }, environment);
      await showAlert(mNow(text.title), mNow(text.description), [
        { title: mNow(msg("OK")), style: "cancel" },
      ]);
      return;
    }
    const confirmed = await confirmAlert({
      title: mNow(msg("Deregister server?")),
      message: `${mNow(msg`“${{ environment: environment.label }}” will be removed from this account.`)} ${mNow(deregisterConfirmationText(environment))}`,
      confirmTitle: mNow(msg("Deregister")),
      destructive: true,
    });
    if (confirmed) void deregister(environment, accountId);
  };

  const hiddenIds =
    hidden.accountId === environmentsState.accountId ? hidden.ids : new Set<string>();
  const environments = (environmentsState.data ?? []).filter(
    (environment) =>
      environment.registrationId === undefined || !hiddenIds.has(environment.registrationId),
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
