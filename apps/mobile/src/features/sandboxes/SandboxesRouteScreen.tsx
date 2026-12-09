import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { normalizeSandboxControlPlaneUrl } from "@t3tools/client-runtime/state/sandbox";
import {
  partitionT3Sandboxes,
  resolveEffectiveDefaultProfile,
  selectDisconnectedConnectableSandboxes,
} from "@t3tools/client-runtime/state/sandbox-logic";
import type { EnvironmentId, SandboxEntry, SandboxProfileInfo } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { part, plural, T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import type { AppBarMenuItem } from "../../components/ui/AppBar.types";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ListRow } from "../../components/ui/ListRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { Menu } from "../../components/ui/Menu";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useSearchToolbarInset } from "../../components/ui/useBarInset";
import { environmentCatalog } from "../../connection/catalog";
import { useThreadShells } from "../../state/entities";
import { saveMobilePreferences } from "../../state/preferences";
import {
  connectAllSandboxes,
  controlPlaneAccountAtom,
  invalidateSandboxStatus,
  sandboxEnvironment,
} from "../../state/sandbox";
import { isControlPlaneSandboxHost } from "../../state/sandbox-host";
import { useAtomCommand } from "../../state/use-atom-command";
import { ConnectionStatusDot } from "../connection/ConnectionStatusDot";
import { SettingsRow } from "../settings/components/SettingsRow";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { MenuSelectRow } from "./SandboxFormRows";
import { SandboxOperationCard } from "./SandboxOperationCard";
import {
  filterSandboxes,
  sandboxSourceLabel,
  sandboxStatusLabel,
  sandboxStatusProblem,
  type SandboxHost,
  type SandboxStatusFilter,
} from "./sandbox-presentation";
import { useSandboxActions, useSandboxConnections } from "./useSandboxActions";
import { useSandboxHost, useSandboxPreferences } from "./useSandboxHost";
import { useSandboxStatus } from "./useSandboxStatus";

export function SandboxesRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const { host, candidates } = useSandboxHost();
  if (host === null) {
    return (
      <SettingsScreen title={gt`Sandboxes`}>
        <View className="flex-1 justify-center px-5">
          <EmptyState
            title={gt`No environment connected`}
            detail={gt`Sandboxes are managed through a connected environment. Connect your computer, then come back here.`}
            actionLabel={gt`Environments`}
            onAction={() => navigation.navigate("SettingsEnvironments")}
          />
        </View>
      </SettingsScreen>
    );
  }
  return <HostSandboxes key={host.environmentId} host={host} candidates={candidates} />;
}

function HostSandboxes(props: {
  readonly host: SandboxHost;
  readonly candidates: ReadonlyArray<SandboxHost>;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const hostId = props.host.environmentId;
  // With a control plane set, this device asks it itself: no environment is involved.
  const direct = isControlPlaneSandboxHost(hostId);
  const status = useSandboxStatus(hostId);
  const account = useAtomValue(controlPlaneAccountAtom);
  const signedOut = AsyncResult.isSuccess(account) && account.value?.signedIn !== true;
  const actions = useSandboxActions(hostId);
  const connectionOf = useSandboxConnections();
  const { controlPlaneUrl, defaultProfileOverride } = useSandboxPreferences();
  const controlPlane = normalizeSandboxControlPlaneUrl(controlPlaneUrl);
  const catalogEntries = useAtomValue(environmentCatalog.catalogValueAtom).entries;
  const threadShells = useThreadShells();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const syncSessions = useAtomCommand(sandboxEnvironment.syncSessions, {
    label: "sandbox sync sessions",
    reportFailure: false,
  });
  const setDefaultProfile = useAtomCommand(sandboxEnvironment.setDefaultProfile, {
    label: "sandbox set default profile",
    reportFailure: false,
  });
  const canSetLocalDefault = useAtomValue(
    sandboxEnvironment.setDefaultProfile.permissionAtom(direct ? null : hostId),
  );
  const [filter, setFilter] = useState<SandboxStatusFilter>("all");
  const [query, setQuery] = useState("");
  const [otherOpen, setOtherOpen] = useState(false);
  const [otherToggledQuery, setOtherToggledQuery] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [settingDefault, setSettingDefault] = useState(false);
  const search = {
    value: query,
    onChangeText: setQuery,
    placeholder: gt`Search sandboxes`,
    clearAccessibilityLabel: gt`Clear sandbox search`,
  };
  const searchInset = useSearchToolbarInset(search);

  const sandboxes = status.data?.sandboxes ?? [];
  const problem = status.data ? sandboxStatusProblem(status.data) : null;
  const visible = filterSandboxes({ sandboxes, filter, query });
  const chatCount = (environmentId: EnvironmentId | null) =>
    environmentId === null
      ? 0
      : threadShells.filter(
          (thread) => thread.environmentId === environmentId && thread.archivedAt === null,
        ).length;
  const hasConnectedChat = (sandbox: SandboxEntry) =>
    chatCount(connectionOf(sandbox).environmentId) > 0;
  const { t3Sandboxes } = partitionT3Sandboxes(sandboxes, hasConnectedChat);
  const { t3Sandboxes: visibleT3, otherSandboxes: visibleOther } = partitionT3Sandboxes(
    visible,
    hasConnectedChat,
  );
  const normalizedQuery = query.trim().toLowerCase();
  const autoExpandOther =
    normalizedQuery.length > 0 && visibleT3.length === 0 && visibleOther.length > 0;
  const effectiveOtherOpen =
    autoExpandOther && otherToggledQuery !== normalizedQuery ? true : otherOpen;
  const unconnected = selectDisconnectedConnectableSandboxes({
    sandboxes: t3Sandboxes,
    catalogEntries,
    hostEnvironmentId: hostId,
  }).filter((sandbox) => connectionOf(sandbox).environmentId === null);

  const refresh = () => invalidateSandboxStatus(hostId, true);
  const profiles = status.data?.profiles ?? [];
  const healthyProfiles = profiles.filter((profile) => !profile.error);
  const effectiveDefaultProfile = status.data
    ? resolveEffectiveDefaultProfile(profiles, status.data.defaultProfile, defaultProfileOverride)
    : null;
  const onSelectDefaultProfile = async (nextValue: string) => {
    if (controlPlane !== null) {
      await savePreferences({
        sandboxDefaultProfile: nextValue === "__control_plane__" ? "" : nextValue,
      });
      return;
    }
    if (settingDefault) return;
    setSettingDefault(true);
    const result = await setDefaultProfile({
      environmentId: hostId,
      input: { profile: nextValue },
    });
    setSettingDefault(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        Dialog.alert(gt`Could not set default profile`, String(squashAtomCommandFailure(result)));
      }
      return;
    }
    if (!result.value.ok) {
      Dialog.alert(
        gt`Could not set default profile`,
        result.value.message || gt`sbx rejected the default profile.`,
      );
      return;
    }
    invalidateSandboxStatus(hostId, true);
  };
  const runSyncSessions = async () => {
    if (syncing) return;
    setSyncing(true);
    const result = await syncSessions({ environmentId: hostId, input: {} });
    setSyncing(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        Dialog.alert(gt`Could not sync sessions`, String(squashAtomCommandFailure(result)));
      }
      return;
    }
    const synced = result.value;
    Dialog.alert(
      gt`Shared sessions`,
      !synced.enabled
        ? gt`Shared sessions are not turned on for ${{ host: props.host.label }}.`
        : (synced.message ??
            gt`Uploaded ${{ uploaded: synced.uploaded.length }}, downloaded ${{ downloaded: synced.downloaded.length }}, reloaded ${{ reloaded: synced.reloaded.length }}.`),
    );
  };

  const renderSandboxRow = (sandbox: SandboxEntry, first: boolean) => {
    const connection = connectionOf(sandbox);
    const chats = chatCount(connection.environmentId);
    return (
      <SandboxRow
        key={sandbox.name}
        first={first}
        sandbox={sandbox}
        detail={[
          sandboxStatusLabel(sandbox, m),
          ...(connection.connected ? [gt`Connected`] : []),
          ...(chats > 0
            ? [
                gt`${plural(
                  { count: chats },
                  {
                    one: part`${{ count: chats }} chat`,
                    other: part`${{ count: chats }} chats`,
                  },
                )}`,
              ]
            : []),
        ].join(" · ")}
        connected={connection.connected}
        disabled={!actions.canOperate || actions.busy}
        onOpenDetail={() => navigation.navigate("SettingsSandboxDetail", { name: sandbox.name })}
        onOpen={() => void actions.open(sandbox)}
        onSleep={() => void actions.sleep(sandbox)}
        onRemove={() => actions.remove(sandbox)}
        onCopySshCommand={() => actions.copySshCommand(sandbox)}
      />
    );
  };

  const menuItems: AppBarMenuItem[] = [
    direct
      ? {
          id: "host",
          title: gt`This device talks to the control plane directly`,
          subtitle: props.host.displayUrl ?? props.host.label,
          disabled: true,
          onPress: () => {},
        }
      : {
          id: "host",
          title: gt`Managed through ${{ host: props.host.label }}`,
          items: props.candidates.map((candidate) => ({
            id: `host:${candidate.environmentId}`,
            title: candidate.label,
            subtitle: candidate.displayUrl ?? undefined,
            selected: candidate.environmentId === hostId,
            onPress: () =>
              void savePreferences({ sandboxHostEnvironmentId: candidate.environmentId }),
          })),
        },
    {
      id: "connect-all",
      title: unconnected.some((sandbox) => sandbox.status === "asleep")
        ? gt`Wake & connect all (${{ count: unconnected.length }})`
        : gt`Connect all (${{ count: unconnected.length }})`,
      disabled: unconnected.length === 0 || actions.busy || !actions.canOperate,
      onPress: () =>
        void connectAllSandboxes({ hostEnvironmentId: hostId, sandboxes: unconnected }),
    },
    // Shared sessions are synced by an S3 Code server, which direct mode has none of.
    ...(direct
      ? []
      : [
          {
            id: "sync-sessions",
            title: gt`Sync shared sessions`,
            disabled: syncing || !actions.canOperate,
            onPress: () => void runSyncSessions(),
          },
        ]),
  ];

  return (
    <SettingsScreen
      title={gt`Sandboxes`}
      search={search}
      refresh={{
        accessibilityLabel: gt`Refresh sandboxes`,
        disabled: status.isPending,
        onPress: refresh,
      }}
      actions={[
        {
          accessibilityLabel: gt`New sandbox`,
          icon: "plus",
          disabled: problem === "unavailable" || !actions.canOperate,
          onPress: () => navigation.navigate("SettingsSandboxNew"),
        },
      ]}
      menus={[{ title: gt`Sandbox options`, icon: "ellipsis", items: menuItems }]}
    >
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: searchInset + Math.max(insets.bottom, 18) + 18 }}
        refreshControl={<RefreshControl refreshing={status.isPending} onRefresh={refresh} />}
      >
        <SandboxOperationCard />

        {direct && signedOut ? (
          <EmptyState
            title={gt`Sign in to the control plane`}
            detail={gt`This device asks the control plane at ${{ url: props.host.label }} itself. Sign in there to list, make and wake your sandboxes.`}
            actionLabel={gt`Sign in`}
            onAction={() => navigation.navigate("SettingsSandboxControlPlane")}
          />
        ) : status.error ? (
          <EmptyState
            title={gt`Could not load sandboxes`}
            detail={
              direct
                ? gt`${{ error: status.error }} This device asks the control plane at ${{ url: props.host.label }} itself.`
                : gt`${{ error: status.error }} Sandbox requests go through ${{ host: props.host.label }}. A sandbox cannot answer them: connect a computer running ${{ product: "S3 Code" }}.`
            }
            actionLabel={gt`Retry`}
            onAction={refresh}
          />
        ) : !status.data ? (
          <Text className="px-2 text-base text-foreground-muted">
            <T>Loading sandboxes…</T>
          </Text>
        ) : problem === "unavailable" ? (
          <EmptyState
            title={gt`${{ host: props.host.label }} has no sbxctl`}
            detail={gt`Install sbxctl there, manage sandboxes through another environment, or set a control plane below.`}
            actionLabel={gt`Check again`}
            onAction={refresh}
          />
        ) : (
          <>
            {problem === "error" && status.data.error ? (
              <Text className="px-2 text-base text-danger-foreground">{status.data.error}</Text>
            ) : null}
            <SegmentedControl
              options={[
                { value: "all", label: gt`All` },
                { value: "awake", label: gt`Awake` },
                { value: "asleep", label: gt`Asleep` },
              ]}
              selected={filter}
              onSelect={setFilter}
            />
            <SettingsSection
              title={gt`Sandboxes`}
              footer={
                controlPlane
                  ? gt`From the control plane at ${{ url: controlPlane }}, asked directly from this device.`
                  : gt`From sbxctl on ${{ host: props.host.label }}.`
              }
            >
              {visibleT3.length === 0 ? (
                <Text className="p-4 text-base text-foreground-muted">
                  {sandboxes.length === 0
                    ? gt`No sandboxes yet. Create one with the plus button.`
                    : visibleOther.length === 0
                      ? gt`No sandboxes match.`
                      : normalizedQuery.length > 0 || filter !== "all"
                        ? gt`No matching S3 Code sandboxes.`
                        : gt`No S3 Code sandboxes yet. Expand all sandboxes below to view existing ones.`}
                </Text>
              ) : (
                visibleT3.map((sandbox, index) => renderSandboxRow(sandbox, index === 0))
              )}
            </SettingsSection>
            {visibleOther.length > 0 ? (
              <SettingsSection>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: effectiveOtherOpen }}
                  onPress={() => {
                    setOtherOpen(!effectiveOtherOpen);
                    setOtherToggledQuery(normalizedQuery);
                  }}
                  className="flex-row items-center justify-between gap-3 px-4 py-3 active:opacity-70"
                >
                  <Text textRole="body" className="font-t3-medium text-foreground">
                    {visibleT3.length === 0 ? gt`All sandboxes` : gt`Other sandboxes`}
                  </Text>
                  <View className="flex-row items-center gap-2">
                    <Text className="text-sm text-foreground-muted">{visibleOther.length}</Text>
                    <SymbolView
                      name={effectiveOtherOpen ? "chevron.down" : "chevron.right"}
                      size={12}
                      tintColorClassName="accent-chevron"
                    />
                  </View>
                </Pressable>
                {effectiveOtherOpen
                  ? visibleOther.map((sandbox) => renderSandboxRow(sandbox, false))
                  : null}
              </SettingsSection>
            ) : null}
            {status.data.profiles.length > 0 ? (
              <SettingsSection title={gt`Profiles`}>
                {status.data.profiles.map((profile) => (
                  <ProfileRow
                    key={profile.name}
                    profile={profile}
                    isDefault={profile.name === effectiveDefaultProfile}
                    onPress={
                      controlPlane
                        ? () =>
                            navigation.navigate("SettingsSandboxProfile", {
                              profile: profile.name,
                            })
                        : undefined
                    }
                  />
                ))}
                {healthyProfiles.length > 0 ? (
                  <MenuSelectRow
                    borderTop
                    label={gt`Default profile`}
                    value={
                      controlPlane !== null
                        ? (defaultProfileOverride ??
                          (status.data.defaultProfile
                            ? gt`Control plane (${{ profile: status.data.defaultProfile }})`
                            : gt`Control plane default`))
                        : (effectiveDefaultProfile ?? gt`None`)
                    }
                    disabled={settingDefault || (controlPlane === null && !canSetLocalDefault)}
                    actions={
                      controlPlane !== null
                        ? [
                            {
                              id: "__control_plane__",
                              title: gt`Control plane default`,
                              ...(status.data.defaultProfile
                                ? {
                                    subtitle: gt`Currently ${{ profile: status.data.defaultProfile }}`,
                                  }
                                : {}),
                              state:
                                defaultProfileOverride === null
                                  ? ("on" as const)
                                  : ("off" as const),
                            },
                            ...healthyProfiles.map((profile) => ({
                              id: profile.name,
                              title: profile.name,
                              subtitle: profile.provider,
                              state:
                                defaultProfileOverride === profile.name
                                  ? ("on" as const)
                                  : ("off" as const),
                            })),
                          ]
                        : healthyProfiles.map((profile) => ({
                            id: profile.name,
                            title: profile.name,
                            subtitle: profile.provider,
                            state:
                              profile.name === effectiveDefaultProfile
                                ? ("on" as const)
                                : ("off" as const),
                          }))
                    }
                    onSelect={(nextValue) => void onSelectDefaultProfile(nextValue)}
                  />
                ) : null}
              </SettingsSection>
            ) : null}
          </>
        )}

        <SettingsSection
          footer={gt`A control plane makes and runs sandboxes for your team, so no machine of yours needs sbxctl or cloud credentials.`}
        >
          <SettingsRow
            icon="cloud"
            label={gt`Control plane`}
            value={controlPlane ?? gt`Not set`}
            valuePosition="below"
            onPress={() => navigation.navigate("SettingsSandboxControlPlane")}
          />
        </SettingsSection>
      </ScrollView>
    </SettingsScreen>
  );
}

function SandboxRow(props: {
  readonly sandbox: SandboxEntry;
  readonly first: boolean;
  readonly detail: string;
  readonly connected: boolean;
  readonly disabled: boolean;
  readonly onOpenDetail: () => void;
  readonly onOpen: () => void;
  readonly onSleep: () => void;
  readonly onRemove: () => void;
  readonly onCopySshCommand: () => void;
}) {
  const gt = useGT();
  const { sandbox } = props;
  const awake = sandbox.status === "awake";
  const source = sandboxSourceLabel(sandbox);
  return (
    <View
      className={
        props.first
          ? "flex-row items-center gap-1 py-3 pl-4 pr-1"
          : "flex-row items-center gap-1 border-t border-border-subtle py-3 pl-4 pr-1"
      }
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[sandbox.name, source, props.detail].filter(Boolean).join(", ")}
        onPress={props.onOpenDetail}
        className="min-w-0 flex-1 flex-row items-center gap-3 active:opacity-70"
      >
        <ConnectionStatusDot state={awake ? "connected" : "connecting"} pulse={false} />
        <View className="min-w-0 flex-1 gap-1">
          <Text textRole="body" className="text-foreground" numberOfLines={1}>
            {sandbox.name}
          </Text>
          {source ? (
            <Text className="text-sm text-foreground-muted" numberOfLines={1}>
              {source}
            </Text>
          ) : null}
          <Text className="text-sm text-foreground-muted" numberOfLines={1}>
            {props.detail}
          </Text>
        </View>
      </Pressable>
      <Menu
        actions={[
          {
            id: "open",
            title: props.connected ? gt`New thread` : awake ? gt`Connect & open` : gt`Wake & open`,
            attributes: { disabled: props.disabled },
          },
          ...(awake
            ? [{ id: "sleep", title: gt`Sleep`, attributes: { disabled: props.disabled } }]
            : []),
          ...(sandbox.sshHost ? [{ id: "copy-ssh", title: gt`Copy SSH command` }] : []),
          {
            id: "remove",
            title: gt`Remove`,
            attributes: { destructive: true, disabled: props.disabled },
          },
        ]}
        onPressAction={({ nativeEvent }) => {
          const action = nativeEvent.event;
          if (action === "open") props.onOpen();
          else if (action === "sleep") props.onSleep();
          else if (action === "copy-ssh") props.onCopySshCommand();
          else if (action === "remove") props.onRemove();
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Actions for ${{ sandbox: sandbox.name }}`}
          className="h-11 w-11 items-center justify-center"
        >
          <SymbolView
            name="ellipsis"
            size={18}
            tintColorClassName="accent-icon"
            type="monochrome"
          />
        </Pressable>
      </Menu>
    </View>
  );
}

function ProfileRow(props: {
  readonly profile: SandboxProfileInfo;
  readonly isDefault: boolean;
  readonly onPress: (() => void) | undefined;
}) {
  const gt = useGT();
  const { profile } = props;
  const count = profile.sandboxCount;
  const content = {
    label: profile.name,
    description: [
      profile.provider,
      gt`${plural(
        { count },
        { one: part`${{ count }} sandbox`, other: part`${{ count }} sandboxes` },
      )}`,
      ...(profile.error ? [profile.error] : []),
    ].join(" · "),
    detail: props.isDefault ? gt`Default` : undefined,
  };
  return props.onPress ? (
    <ListRow {...content} onPress={props.onPress} />
  ) : (
    <ListRowLayout {...content} />
  );
}
