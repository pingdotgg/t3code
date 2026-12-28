import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  errorDisplayMessage,
  findErrorTraceId,
  translatableError,
} from "@t3tools/client-runtime/errors";
import {
  hostRequestObservedLabel,
  managedRelaySessionAtom,
  readManagedRelaySnapshotState,
  verifiedHostRequestCode,
  type HostRequestDecision,
} from "@t3tools/client-runtime/relay";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  isManagedTunnelProviderKind,
  type RelayClientEnvironmentRecord,
  type RelayHostRequest,
} from "@t3tools/contracts/relay";
import { T3UIKit } from "app-t3uikit";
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
  cloudAccountAtom,
  decideManagedRelayHostRequestCommand,
  deregisterRelayEnvironment,
  useManagedRelayHostRequests,
  managedRelayQueries,
  relayEnvironmentDiscovery,
  signOutOfConnect,
  startCloudAccount,
} from "../../state/cloud.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useAppearanceTypography } from "../../ui/fonts.ts";
import { useTheme } from "../../ui/theme.ts";
import { RELAY_URL } from "../../cloud/config.ts";
import { AccountSignInForm } from "./AccountSignInForm.tsx";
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
  return isManagedTunnelProviderKind(environment.endpoint.providerKind)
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

let native: T3UIKit | undefined;
const uikit = () => (native ??= new T3UIKit());

/** What the open account sheet shows. Fixed while it is open, so it never swaps as it closes. */
const accountSheetAtom = Atom.make<"closed" | "sign-in" | "profile">("closed").pipe(
  Atom.keepAlive,
  Atom.withLabel("nitro:t3-connect:account-sheet"),
);

export const accountSheetOpenAtom = Atom.make((get) => get(accountSheetAtom) !== "closed").pipe(
  Atom.withLabel("nitro:t3-connect:account-sheet-open"),
);

function AccountSheet() {
  const page = useAtomValue(accountSheetAtom);
  if (page === "closed") return null;
  return page === "profile" ? (
    <T3ConnectProfilePage />
  ) : (
    <AccountSignInForm
      onSignedIn={() => {
        // Closed by hand while signing in: a sheet above or after it must stay.
        if (appAtomRegistry.get(accountSheetAtom) === "sign-in") uikit().dismissSheet();
      }}
    />
  );
}

async function signOut() {
  const confirmed = await confirmAlert({
    title: mNow(msg("Sign out?")),
    message: mNow(msg("Servers reached through this account are removed from this device.")),
    confirmTitle: mNow(msg("Sign out")),
    destructive: true,
  });
  if (!confirmed) return;
  uikit().dismissSheet();
  await signOutOfConnect().catch((error: unknown) =>
    showAlert(
      mNow(msg("Could not sign out")),
      errorDisplayMessage(error) ?? mNow(msg("Try again in a moment.")),
      [{ title: mNow(msg("OK")), style: "cancel" }],
    ),
  );
}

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

  const muted = (key: string, text: string, color = theme.muted) => (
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
        color={primary ? theme.foreground : theme.muted}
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
        color={theme.muted}
        layout={{ paddingLeft: 24, paddingRight: 24, paddingTop: 32, paddingBottom: 16 }}
      >
        {m(msg("Machines waiting to join")).toUpperCase()}
      </Text>
      <View layout={{ height: 1 }} style={{ background: theme.separator }} />
      {requests.error !== null ? (
        <ProfileCell key="host-requests-error">
          <View layout={{ flex: 1 }}>{muted("error", requests.error, theme.danger)}</View>
          {action("retry", m(msg("Retry")), requests.refresh, true)}
        </ProfileCell>
      ) : null}
      {list.map((request) => {
        const code = verifiedHostRequestCode(request);
        const observed = hostRequestObservedLabel(request);
        const { hostName, platform, arch, version } = request.reported;
        const requested = formatRelativeTimeSentence(request.createdAt, requestedAgo, m, now);
        return (
          <ProfileCell key={request.requestId}>
            <View layout={{ flex: 1, gap: 4 }}>
              <Text fontSize={16} color={theme.foreground} numberOfLines={1} iosRenderer="label">
                {hostName}
              </Text>
              {muted(
                "reported",
                m(
                  msg`Reported: ${{ platform }} ${{ arch }}, ${{ product: "CabriCode" }} ${{ version }}`,
                ),
              )}
              {observed ? muted("observed", m(msg`Seen from ${{ observed }}`)) : null}
              {requested ? muted("age", requested) : null}
              {code ? (
                <>
                  <Text
                    key="code"
                    fontSize={16}
                    color={theme.foreground}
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
          </ProfileCell>
        );
      })}
    </View>
  );
}

/** apps/mobile's T3ConnectProfilePage: the account's registered servers, under who is signed in. */
function T3ConnectProfilePage() {
  const theme = useTheme();
  const m = useMessages();
  const environmentsState = useManagedRelayEnvironments();
  const account = useAtomValue(cloudAccountAtom);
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
        msg`“${{ environment: environment.label }}” will be removed from this account. ${{ product: "CabriCode Cloud" }} access will be revoked, any managed tunnel will be removed, and a host space will become available. Local connections on your devices are not changed.`,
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
      <ProfileRow
        key="error"
        title={m(msg`Could not load ${{ product: "CabriCode Cloud" }} environments`)}
        subtitle={environmentsState.error}
      />,
    );
    if (errorTraceId !== null) {
      rows.push(
        <Pressable key="trace" onPress={() => copyText(errorTraceId)}>
          <ProfileCell>
            <Text fontSize={16} fontWeight="semibold" color={theme.foreground}>
              {m(msg("Copy trace ID"))}
            </Text>
          </ProfileCell>
        </Pressable>,
      );
    }
  } else if (initialLoad) {
    rows.push(
      <ProfileCell key="loading">
        <Text fontSize={16} color={theme.muted}>
          {m(msg("Loading environments"))}
        </Text>
      </ProfileCell>,
    );
  } else if (environments.length === 0) {
    rows.push(
      <ProfileRow
        key="empty"
        title={m(msg("No servers registered"))}
        subtitle={m(
          msg`Link a server from its local Settings to reach it through ${{ product: "CabriCode Cloud" }}.`,
        )}
      />,
    );
  } else {
    for (const environment of environments) {
      const busy = deregisteringId === environment.environmentId;
      rows.push(
        <ProfileRow
          key={environment.environmentId}
          title={environment.label}
          subtitle={`${linkedAtLabel(environment.linkedAt, m)} · ${endpointLabel(environment, m)}`}
          accessory={
            busy ? (
              <Text fontSize={14} color={theme.muted}>
                {m(msg("Deregistering…"))}
              </Text>
            ) : (
              <Pressable
                onPress={() => void openActions(environment)}
                layout={{ width: 30, height: 30, alignItems: "center", justifyContent: "center" }}
                style={{ opacity: deregisteringId === null ? 1 : 0.5 }}
              >
                <Icon name="ellipsis" size={18} color={theme.muted} />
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
      background={theme.sheet}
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
      <View key="account">
        <ProfileRow title={account?.email ?? ""} subtitle={m(msg("Signed in"))} />
        <Pressable onPress={() => void signOut()}>
          <ProfileCell>
            <Text fontSize={16} fontWeight="semibold" color={theme.danger}>
              {m(msg("Sign out"))}
            </Text>
          </ProfileCell>
        </Pressable>
      </View>
      <HostRequestRows key="host-requests" />
      <View key="header">
        <Text
          fontSize={12}
          fontWeight="medium"
          color={theme.muted}
          layout={{ paddingLeft: 24, paddingRight: 24, paddingTop: 32, paddingBottom: 16 }}
        >
          {m(msg("Registered servers")).toUpperCase()}
        </Text>
        <View layout={{ height: 1 }} style={{ background: theme.separator }} />
      </View>
      {rows}
      <Text
        key="footer"
        fontSize={12}
        lineHeight={18}
        color={theme.muted}
        numberOfLines={0}
        layout={{ paddingLeft: 24, paddingRight: 24, paddingTop: 24 }}
      >
        {m(msg("Connections on this device are managed in Settings."))}
      </Text>
    </ScrollPage>
  );
}

function ProfileCell(props: { readonly children: ReactNode }) {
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
      <View layout={{ height: 1 }} style={{ background: theme.separator }} />
    </View>
  );
}

function ProfileRow(props: {
  readonly title: string;
  readonly subtitle: string;
  readonly accessory?: ReactNode;
}) {
  const theme = useTheme();
  return (
    <ProfileCell>
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={16} color={theme.foreground} numberOfLines={1} iosRenderer="label">
          {props.title}
        </Text>
        <Text fontSize={14} color={theme.muted} numberOfLines={2}>
          {props.subtitle}
        </Text>
      </View>
      {props.accessory}
    </ProfileCell>
  );
}

let accountPage: ViewController | undefined;

/** Opens apps/mobile's account sheet: sign-in, or the profile. Its React root is made once. */
export function openAccount(): void {
  void presentAccount().catch((error: unknown) =>
    showAlert(
      mNow(msg("Could not open your account")),
      errorDisplayMessage(error) ?? mNow(msg("Try again in a moment.")),
      [{ title: mNow(msg("OK")), style: "cancel" }],
    ),
  );
}

async function presentAccount(): Promise<void> {
  if (RELAY_URL === "") throw translatableError(msg("This build has no account server."));
  await startCloudAccount();
  if (appAtomRegistry.get(accountSheetOpenAtom)) return;
  if (accountPage === undefined) {
    accountPage = new ViewController();
    renderRoot(
      <RegistryContext.Provider value={appAtomRegistry}>
        <AccountSheet />
      </RegistryContext.Provider>,
      accountPage,
    );
  }
  const before = appAtomRegistry.get(cloudAccountAtom)?.userId ?? null;
  if (before !== null) {
    managedRelayQueries.refreshHostRequests(appAtomRegistry, before);
    managedRelayQueries.refreshEnvironments(appAtomRegistry, before);
  }
  appAtomRegistry.set(accountSheetAtom, before === null ? "sign-in" : "profile");
  uikit().presentSheet(
    accountPage,
    mNow(msg("Account")),
    "",
    () => {},
    () => {
      appAtomRegistry.set(accountSheetAtom, "closed");
      const after = appAtomRegistry.get(cloudAccountAtom)?.userId ?? null;
      if (after !== null && after !== before) {
        void requestConnectOnboarding(after).catch(() => undefined);
      }
    },
  );
}
