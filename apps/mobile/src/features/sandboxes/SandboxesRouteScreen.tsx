import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { normalizeSandboxControlPlaneUrl } from "@t3tools/client-runtime/state/sandbox";
import {
  isSandboxOwnedByUser,
  partitionSandboxesByStatus,
  partitionT3Sandboxes,
  resolveEffectiveDefaultProfile,
  selectDisconnectedConnectableSandboxes,
  summarizeSandboxUsage,
  type SandboxOwnerIdentity,
} from "@t3tools/client-runtime/state/sandbox-logic";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SandboxEntry, SandboxProfileInfo } from "@t3tools/contracts/sandbox";
import { displaySandboxName } from "@t3tools/shared/sandbox/sandboxNames";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { part, plural, T, useGT, useMessages, Var } from "gt-react-native";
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
import { sandboxNameScriptAtom, saveMobilePreferences } from "../../state/preferences";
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
            title={gt`Sandboxes unavailable`}
            detail={gt`Connect a computer with sbxctl installed or set a control plane to see and make sandboxes.`}
            actionLabel={gt`Set control plane`}
            onAction={() => navigation.navigate("SettingsSandboxControlPlane")}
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
  const [filter, setFilter] = useState<SandboxStatusFilter>("all");
  const [query, setQuery] = useState("");
  const [sleepingOpen, setSleepingOpen] = useState(false);
  const [sleepingToggledQuery, setSleepingToggledQuery] = useState<string | null>(null);
  const [otherOpen, setOtherOpen] = useState(false);
  const [otherToggledQuery, setOtherToggledQuery] = useState<string | null>(null);
  const [profilesOpen, setProfilesOpen] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const search = {
    value: query,
    onChangeText: setQuery,
    placeholder: gt`Search sandboxes`,
    clearAccessibilityLabel: gt`Clear sandbox search`,
  };
  const searchInset = useSearchToolbarInset(search);

  const accountData = AsyncResult.isSuccess(account) ? account.value : null;
  const ownerIdentity: SandboxOwnerIdentity = {
    owner: status.data?.currentOwner,
    person: accountData?.person,
    email: accountData?.email,
  };
  const sandboxes = status.data?.sandboxes ?? [];
  const problem = status.data ? sandboxStatusProblem(status.data) : null;
  const visible = filterSandboxes({ sandboxes, filter, query, preferredOwner: ownerIdentity });
  const usageSummary = summarizeSandboxUsage({ sandboxes, currentOwner: ownerIdentity });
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
  const { awakeSandboxes: awakeT3, sleepingSandboxes: sleepingT3 } =
    partitionSandboxesByStatus(visibleT3);
  const primaryT3 = filter === "asleep" ? sleepingT3 : awakeT3;
  const collapsibleSleepingT3 = filter === "all" ? sleepingT3 : [];
  const normalizedQuery = query.trim().toLowerCase();
  const autoExpandSleeping =
    normalizedQuery.length > 0 && primaryT3.length === 0 && collapsibleSleepingT3.length > 0;
  const effectiveSleepingOpen =
    autoExpandSleeping && sleepingToggledQuery !== normalizedQuery ? true : sleepingOpen;
  const autoExpandOther =
    normalizedQuery.length > 0 &&
    primaryT3.length === 0 &&
    collapsibleSleepingT3.length === 0 &&
    visibleOther.length > 0;
  const effectiveOtherOpen =
    autoExpandOther && otherToggledQuery !== normalizedQuery ? true : otherOpen;

  const showOwnershipSplit = usageSummary.hasKnownOwner && usageSummary.hasOwnedSandboxes;
  const mobileShareSegments = (
    showOwnershipSplit && usageSummary.hasOtherOwners
      ? [
          {
            key: "your-awake",
            label: gt`Your awake`,
            count: usageSummary.yours.awake,
            barClassName: "h-full rounded-full bg-emerald-500",
            dotClassName: "size-2 rounded-full bg-emerald-500",
          },
          {
            key: "your-asleep",
            label: gt`Your sleeping`,
            count: usageSummary.yours.asleep,
            barClassName: "h-full rounded-full bg-amber-500",
            dotClassName: "size-2 rounded-full bg-amber-500",
          },
          {
            key: "others-awake",
            label: gt`Others awake`,
            count: usageSummary.others.awake,
            barClassName: "h-full rounded-full bg-sky-500",
            dotClassName: "size-2 rounded-full bg-sky-500",
          },
          {
            key: "others-asleep",
            label: gt`Others sleeping`,
            count: usageSummary.others.asleep,
            barClassName: "h-full rounded-full bg-subtle-strong",
            dotClassName: "size-2 rounded-full bg-subtle-strong",
          },
        ]
      : [
          {
            key: "awake",
            label: gt`Awake`,
            count: usageSummary.all.awake,
            barClassName: "h-full rounded-full bg-emerald-500",
            dotClassName: "size-2 rounded-full bg-emerald-500",
          },
          {
            key: "asleep",
            label: gt`Sleeping`,
            count: usageSummary.all.asleep,
            barClassName: "h-full rounded-full bg-amber-500",
            dotClassName: "size-2 rounded-full bg-amber-500",
          },
        ]
  ).filter((segment) => segment.count > 0);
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
    await savePreferences({
      sandboxDefaultProfile: nextValue === "__default__" ? "" : nextValue,
    });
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
        ? gt`Shared sessions are not turned on for ${{ host: props.host.displayLabel }}.`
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
          ...(sandbox.owner
            ? [
                isSandboxOwnedByUser(sandbox, ownerIdentity)
                  ? gt`${{ owner: sandbox.owner }} (you)`
                  : sandbox.owner,
              ]
            : []),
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
          subtitle: props.host.displayUrl ?? props.host.displayLabel,
          disabled: true,
          onPress: () => {},
        }
      : {
          id: "host",
          title: gt`Managed through ${{ host: props.host.displayLabel }}`,
          items: props.candidates.map((candidate) => ({
            id: `host:${candidate.environmentId}`,
            title: candidate.displayLabel,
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
            detail={gt`This device asks the control plane at ${{ url: props.host.displayLabel }} itself. Sign in there to list, make and wake your sandboxes.`}
            actionLabel={gt`Sign in`}
            onAction={() => navigation.navigate("SettingsSandboxControlPlane")}
          />
        ) : status.error ? (
          <EmptyState
            title={gt`Could not load sandboxes`}
            detail={
              direct
                ? gt`${{ error: status.error }} This device asks the control plane at ${{ url: props.host.displayLabel }} itself.`
                : gt`${{ error: status.error }} Sandbox requests go through ${{ host: props.host.displayLabel }}. A sandbox cannot answer them: connect a computer running ${{ product: "S3 Code" }}.`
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
            title={gt`Sandboxes unavailable`}
            detail={gt`Install sbxctl on ${{ host: props.host.displayLabel }} or set a control plane below.`}
            actionLabel={gt`Check again`}
            onAction={refresh}
          />
        ) : (
          <>
            {problem === "error" && status.data.error ? (
              <Text className="px-2 text-base text-danger-foreground">{status.data.error}</Text>
            ) : null}
            {sandboxes.length > 0 ? (
              <SettingsSection
                title={showOwnershipSplit ? gt`Your sandboxes` : gt`Sandbox summary`}
              >
                <View className="gap-3 px-4 py-3.5">
                  <View className="flex-row items-end justify-between gap-3">
                    {showOwnershipSplit ? (
                      <>
                        <View className="gap-0.5">
                          {usageSummary.currentOwnerLabel ? (
                            <Text className="text-xs text-foreground-muted">
                              {usageSummary.currentOwnerLabel}
                            </Text>
                          ) : null}
                          <Text className="font-t3-semibold text-2xl text-foreground tabular-nums">
                            {usageSummary.yours.total}
                          </Text>
                          <Text className="text-sm text-foreground-muted tabular-nums">
                            <T>
                              <Var>{usageSummary.yours.awake}</Var> awake ·{" "}
                              <Var>{usageSummary.yours.asleep}</Var> asleep
                            </T>
                          </Text>
                        </View>
                        {usageSummary.hasOtherOwners ? (
                          <View className="items-end gap-0.5">
                            <Text className="text-xs text-foreground-muted">
                              <T>All sandboxes</T>
                            </Text>
                            <Text className="text-sm text-foreground-muted tabular-nums">
                              <T>
                                <Var>{usageSummary.all.awake}</Var> awake ·{" "}
                                <Var>{usageSummary.all.total}</Var> total
                              </T>
                            </Text>
                          </View>
                        ) : null}
                      </>
                    ) : (
                      <View className="gap-0.5">
                        <Text className="font-t3-semibold text-2xl text-foreground tabular-nums">
                          {usageSummary.all.total}
                        </Text>
                        <Text className="text-sm text-foreground-muted tabular-nums">
                          <T>
                            <Var>{usageSummary.all.awake}</Var> awake ·{" "}
                            <Var>{usageSummary.all.asleep}</Var> asleep
                          </T>
                        </Text>
                      </View>
                    )}
                  </View>

                  {mobileShareSegments.length > 0 ? (
                    <>
                      <View className="h-2 flex-row gap-0.5 overflow-hidden rounded-full bg-subtle">
                        {mobileShareSegments.map((segment) => (
                          <View
                            key={segment.key}
                            className={segment.barClassName}
                            style={{ flex: segment.count }}
                          />
                        ))}
                      </View>
                      <View className="flex-row flex-wrap gap-x-3 gap-y-1">
                        {mobileShareSegments.map((segment) => (
                          <View key={segment.key} className="flex-row items-center gap-1.5">
                            <View className={segment.dotClassName} />
                            <Text className="text-xs text-foreground-muted tabular-nums">
                              {gt`${{ label: segment.label }}: ${{ count: segment.count }}`}
                            </Text>
                          </View>
                        ))}
                      </View>
                    </>
                  ) : null}
                </View>
              </SettingsSection>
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
                  : gt`From sbxctl on ${{ host: props.host.displayLabel }}.`
              }
            >
              {primaryT3.length === 0 ? (
                <Text className="p-4 text-base text-foreground-muted">
                  {sandboxes.length === 0
                    ? gt`No sandboxes yet. Create one with the plus button.`
                    : collapsibleSleepingT3.length === 0 && visibleOther.length === 0
                      ? gt`No sandboxes match.`
                      : collapsibleSleepingT3.length > 0
                        ? normalizedQuery.length > 0
                          ? gt`No matching awake S3 Code sandboxes.`
                          : gt`No awake S3 Code sandboxes. Expand sleeping sandboxes below to wake one.`
                        : normalizedQuery.length > 0 || filter !== "all"
                          ? gt`No matching S3 Code sandboxes.`
                          : gt`No S3 Code sandboxes yet. Expand all sandboxes below to view existing ones.`}
                </Text>
              ) : (
                primaryT3.map((sandbox, index) => renderSandboxRow(sandbox, index === 0))
              )}
            </SettingsSection>
            {collapsibleSleepingT3.length > 0 ? (
              <SettingsSection>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: effectiveSleepingOpen }}
                  onPress={() => {
                    setSleepingOpen(!effectiveSleepingOpen);
                    setSleepingToggledQuery(normalizedQuery);
                  }}
                  className="flex-row items-center justify-between gap-3 px-4 py-3 active:opacity-70"
                >
                  <Text textRole="body" className="font-t3-medium text-foreground">
                    {gt`Sleeping sandboxes`}
                  </Text>
                  <View className="flex-row items-center gap-2">
                    <Text className="text-sm text-foreground-muted">
                      {collapsibleSleepingT3.length}
                    </Text>
                    <SymbolView
                      name={effectiveSleepingOpen ? "chevron.down" : "chevron.right"}
                      size={12}
                      tintColorClassName="accent-chevron"
                    />
                  </View>
                </Pressable>
                {effectiveSleepingOpen
                  ? collapsibleSleepingT3.map((sandbox) => renderSandboxRow(sandbox, false))
                  : null}
              </SettingsSection>
            ) : null}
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
                    {primaryT3.length === 0 && collapsibleSleepingT3.length === 0
                      ? gt`All sandboxes`
                      : gt`Other sandboxes`}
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
              <SettingsSection>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: profilesOpen }}
                  onPress={() => setProfilesOpen((open) => !open)}
                  className="flex-row items-center justify-between gap-3 px-4 py-3 active:opacity-70"
                >
                  <Text textRole="body" className="font-t3-medium text-foreground">
                    {gt`Profiles`}
                  </Text>
                  <View className="flex-row items-center gap-2">
                    <Text className="text-sm text-foreground-muted">
                      {status.data.profiles.length}
                    </Text>
                    <SymbolView
                      name={profilesOpen ? "chevron.down" : "chevron.right"}
                      size={12}
                      tintColorClassName="accent-chevron"
                    />
                  </View>
                </Pressable>
                {profilesOpen ? (
                  <View className="border-t border-border-subtle">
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
                          defaultProfileOverride ??
                          (status.data.defaultProfile
                            ? controlPlane
                              ? gt`Control plane (${{ profile: status.data.defaultProfile }})`
                              : gt`Host (${{ profile: status.data.defaultProfile }})`
                            : controlPlane
                              ? gt`Control plane default`
                              : gt`Host default`)
                        }
                        actions={[
                          {
                            id: "__default__",
                            title: controlPlane ? gt`Control plane default` : gt`Host default`,
                            ...(status.data.defaultProfile
                              ? {
                                  subtitle: gt`Currently ${{ profile: status.data.defaultProfile }}`,
                                }
                              : {}),
                            state:
                              defaultProfileOverride === null ? ("on" as const) : ("off" as const),
                          },
                          ...healthyProfiles.map((profile) => ({
                            id: profile.name,
                            title: profile.name,
                            ...(profile.provider ? { subtitle: profile.provider } : {}),
                            state:
                              defaultProfileOverride === profile.name
                                ? ("on" as const)
                                : ("off" as const),
                          })),
                        ]}
                        onSelect={(nextValue) => void onSelectDefaultProfile(nextValue)}
                      />
                    ) : null}
                  </View>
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
  const sandboxNameScript = useAtomValue(sandboxNameScriptAtom);
  const name = displaySandboxName(sandbox.name, sandboxNameScript);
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
        accessibilityLabel={[name, source, props.detail].filter(Boolean).join(", ")}
        onPress={props.onOpenDetail}
        className="min-w-0 flex-1 flex-row items-center gap-3 active:opacity-70"
      >
        <ConnectionStatusDot state={awake ? "connected" : "connecting"} pulse={false} />
        <View className="min-w-0 flex-1 gap-1">
          <Text textRole="body" className="text-foreground" numberOfLines={1}>
            {name}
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
          accessibilityLabel={gt`Actions for ${{ sandbox: name }}`}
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
      ...(profile.provider ? [profile.provider] : []),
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
