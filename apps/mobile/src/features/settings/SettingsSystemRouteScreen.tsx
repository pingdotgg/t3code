import { Chip } from "../../components/ui/Chip";
// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { executeAtomQuery, atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
import { useIsFocused, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  summarizeHostResources,
  type HostStorageSummary,
} from "@t3tools/client-runtime/host-storage";
import {
  emptyMonitor,
  updateMonitor,
  monitorTabs,
  type MonitorTab,
} from "@t3tools/client-runtime/system-monitor";
import { MonitorPanels } from "./MonitorPanels";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import { DEFAULT_SYSTEM_MONITOR_REFRESH_SECONDS } from "@t3tools/contracts/settings";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { FitSheet } from "../../components/ui/FitSheet";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { ListSection } from "../../components/ui/ListSection";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useAppForeground } from "../../lib/appState";
import { useProject, useQuietThreadShell } from "../../state/entities";
import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useOpenLinkedThread } from "../threads/useOpenLinkedThread";
import { ThreadBuildHistory } from "../threads/ThreadBuildHistory";
import { ThreadProgressCard } from "../threads/ThreadProgressCard";
import { ThreadTaskCard } from "../threads/ThreadTaskCard";
import { SonyHomeTheater } from "./SonyHomeTheater";
import { EnvironmentDoctor } from "./EnvironmentDoctor";
import { ListeningPorts } from "./ListeningPorts";
import { ProviderLibrary } from "./ProviderLibrary";
import { StorageAnalysis } from "./StorageAnalysis";
import { SettingsScreen } from "./components/SettingsScreen";
import { pushSettingsPage } from "./settings-navigation";

type SystemProps = StaticScreenProps<
  | {
      readonly environmentId?: EnvironmentId;
      readonly ports?: boolean;
      readonly library?: boolean;
      readonly threadId?: ThreadId;
    }
  | undefined
>;

export function SettingsSystemRouteScreen({ route }: SystemProps) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const { environments } = useEnvironments();
  const openThread = useOpenLinkedThread();
  const hosts = environments.filter((host) => host.connection.phase === "connected");
  const [selected, setSelected] = useState<EnvironmentId | null | undefined>(
    route.params?.environmentId,
  );
  const [tab, setTab] = useState<MonitorTab | "doctor" | "library">(
    route.params?.library ? "library" : route.params?.ports ? "ports" : "overview",
  );
  const tools = [
    { value: "doctor", label: gt`Doctor` },
    { value: "library", label: gt`AI tools` },
  ] as const;
  const host =
    selected === undefined && hosts.length === 1
      ? hosts[0]
      : hosts.find((item) => item.environmentId === selected);
  return (
    <SettingsScreen title={gt`System`}>
      <ScreenScrollView
        className="flex-1"
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}
        keyboardShouldPersistTaps="handled"
        contentInsetAdjustmentBehavior="automatic"
      >
        {!host ? (
          <ListSection title={gt`Select an environment`}>
            {hosts.length === 0 ? (
              <Text className="p-4 text-foreground-muted">{gt`No connected environments`}</Text>
            ) : (
              hosts.map((item) => (
                <ListRow
                  key={item.environmentId}
                  icon="desktopcomputer"
                  label={item.label}
                  description={item.displayUrl ?? undefined}
                  onPress={() => setSelected(item.environmentId)}
                />
              ))
            )}
          </ListSection>
        ) : (
          <>
            <View className="flex-row items-center gap-4">
              <Pressable
                accessibilityRole="button"
                className="min-h-10 flex-1 justify-center"
                disabled={hosts.length === 1}
                onPress={() => setSelected(null)}
              >
                <Text numberOfLines={1} className="font-t3-medium text-foreground">
                  {host.label}
                  {hosts.length > 1 ? " ▾" : ""}
                </Text>
                <Text numberOfLines={1} textRole="caption" className="text-foreground-muted">
                  {host.displayUrl}
                </Text>
              </Pressable>
              {tools.map(({ value, label }) => (
                <Pressable
                  key={value}
                  accessibilityRole="button"
                  accessibilityState={{ selected: tab === value }}
                  className="min-h-10 justify-center"
                  onPress={() => setTab(value)}
                >
                  <Text
                    textRole="footnote"
                    className={tab === value ? "text-primary" : "text-foreground-muted"}
                  >
                    {label}
                  </Text>
                </Pressable>
              ))}
            </View>
            <SegmentedControl
              role="tab"
              size="compact"
              options={monitorTabs.map(({ value, label }) => ({ value, label: m(label) }))}
              selected={tab}
              onSelect={setTab}
            />
            {tab === "overview" && (
              <ThreadProgressCard
                environmentId={host.environmentId}
                onOpenThread={(threadId) =>
                  openThread({ environmentId: host.environmentId, threadId })
                }
              />
            )}
            {tab === "overview" && (
              <SonyHomeTheater key={host.environmentId} environmentId={host.environmentId} />
            )}
            {tab === "doctor" ? (
              <EnvironmentDoctor key={host.environmentId} environmentId={host.environmentId} />
            ) : tab === "ports" ? (
              <ListeningPorts
                key={host.environmentId}
                environmentId={host.environmentId}
                threadId={
                  route.params?.environmentId === host.environmentId
                    ? (route.params?.threadId ?? null)
                    : null
                }
              />
            ) : tab === "library" ? (
              <ProviderLibrary
                key={host.environmentId}
                environmentId={host.environmentId}
                onOpen={(threadId) => openThread({ environmentId: host.environmentId, threadId })}
              />
            ) : (
              <HostResources
                key={host.environmentId}
                environmentId={host.environmentId}
                storage={tab === "storage"}
                processes={tab === "processes"}
                arch={host.serverConfig?.environment.platform.arch}
                onStorage={() => setTab("storage")}
              />
            )}
          </>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

export function ThreadDetailsSheet({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId; readonly threadId: ThreadId }>) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId } = route.params;
  const thread = useQuietThreadShell(route.params);
  const project = useProject(thread ? { environmentId, projectId: thread.projectId } : null);
  const { presentationById } = useEnvironments();
  const host = presentationById.get(environmentId);
  return (
    <FitSheet
      header={<SheetHeader title={gt`Thread details`} onClose={() => navigation.goBack()} />}
    >
      {thread ? (
        <ListSection>
          <View className="gap-1.5 p-4">
            <Text selectable className="font-t3-medium text-foreground">
              {thread.title}
            </Text>
            <Text textRole="footnote" className="text-foreground-muted">
              {[host?.entry.target.label, project?.title, thread.branch]
                .filter(Boolean)
                .join("  ·  ")}
            </Text>
            <Text selectable textRole="footnote" className="text-foreground-muted">
              {thread.worktreePath ?? project?.workspaceRoot}
            </Text>
          </View>
        </ListSection>
      ) : null}
      <ThreadTaskCard threadRef={route.params} details />
      <ThreadBuildHistory environmentId={environmentId} threadId={route.params.threadId} />
      <HostResources environmentId={environmentId} />
      <ListSection>
        <ListRow
          icon="chart.bar.xaxis"
          label={gt`System monitor`}
          description={gt`Performance, processes, storage and ports`}
          onPress={() => pushSettingsPage(navigation, "SettingsSystem", { environmentId })}
        />
      </ListSection>
    </FitSheet>
  );
}

function HostResources({
  environmentId,
  storage = false,
  processes = false,
  arch,
  onStorage,
}: {
  readonly environmentId: EnvironmentId;
  readonly storage?: boolean;
  readonly processes?: boolean;
  readonly arch?: string | undefined;
  readonly onStorage?: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const detailed = !!onStorage;
  const [paused, setPaused] = useState(false);
  const [monitor, setMonitor] = useState(emptyMonitor);
  const foreground = useAppForeground();
  const focused = useIsFocused();
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const { presentationById } = useEnvironments();
  const refreshSeconds =
    presentationById.get(environmentId)?.serverConfig?.settings.systemMonitorRefreshSeconds ??
    DEFAULT_SYSTEM_MONITOR_REFRESH_SECONDS;
  const resources = useEnvironmentQuery(
    !canRead
      ? null
      : storage
        ? serverEnvironment.hostResources({ environmentId, input: {} })
        : focused && foreground && !paused
          ? detailed
            ? serverEnvironment.liveSystemMonitor({
                environmentId,
                input: {
                  includeGpu: true,
                  detailed: true,
                  refreshIntervalMs: refreshSeconds * 1000,
                },
              })
            : serverEnvironment.liveHostResources({
                environmentId,
                input: {
                  includeGpu: true,
                  live: true,
                  refreshIntervalMs: refreshSeconds * 1000,
                },
              })
          : null,
  );
  const sample = resources.data;
  const live = detailed && !storage;
  const current = updateMonitor(monitor, live ? sample : null);
  if (current !== monitor) setMonitor(current);
  const snapshot = live ? current.snapshot : sample;
  if (!canRead)
    return <Text className="text-foreground-muted">{gt`Host resources are unavailable.`}</Text>;
  if (!snapshot)
    return (
      <ListSection problem={resources.error ?? undefined}>
        {resources.error ? (
          <ListActionRow label={gt`Try again`} icon="arrow.clockwise" onPress={resources.refresh} />
        ) : (
          <Text className="p-4 text-foreground-muted">{gt`Loading host resources…`}</Text>
        )}
      </ListSection>
    );
  if (!storage)
    return onStorage ? (
      <MonitorPanels
        environmentId={environmentId}
        snapshot={snapshot}
        history={current.history}
        arch={arch}
        processes={processes}
        refreshSeconds={refreshSeconds}
        paused={paused}
        onPause={() => setPaused(!paused)}
        refresh={resources.refresh}
        onStorage={onStorage}
      />
    ) : (
      <Overview snapshot={snapshot} />
    );
  return (
    <>
      <Storage
        key={environmentId}
        environmentId={environmentId}
        summary={summarizeHostResources(snapshot).storage}
        refresh={resources.refresh}
      />
      <ListSection>
        <ListRow
          icon="square.on.square"
          label={gt`Manage worktrees`}
          description={gt`Review branches and remove unused checkouts`}
          onPress={() =>
            navigation.navigate("ManageWorktrees", {
              targets: [{ environmentId, projectId: null }],
            })
          }
        />
      </ListSection>
    </>
  );
}

function Meter({
  label,
  percent,
  detail,
}: {
  readonly label: string;
  readonly percent: number | null;
  readonly detail?: string | undefined;
}) {
  const gt = useGT();
  return (
    <View className="gap-2 px-4 py-3">
      <View className="flex-row items-center justify-between gap-3">
        <Text className="shrink font-t3-medium text-foreground">{label}</Text>
        <Text className="text-foreground-muted">
          {percent === null ? gt`Unavailable` : `${percent}%`}
        </Text>
      </View>
      {percent !== null ? (
        <View className="h-1.5 overflow-hidden rounded-full bg-subtle-strong">
          <View className="h-full rounded-full bg-primary" style={{ width: `${percent}%` }} />
        </View>
      ) : null}
      {detail ? (
        <Text textRole="footnote" className="text-foreground-muted">
          {detail}
        </Text>
      ) : null}
    </View>
  );
}

function Overview({ snapshot }: { snapshot: HostResourcesSnapshot }) {
  const gt = useGT();
  const m = useMessages();
  const summary = summarizeHostResources(snapshot);
  const { cpuPercent, memory, swap, gpus, storage } = summary;
  const cpuDetail = [
    snapshot.cpuModel,
    summary.cpuFrequencyLabel,
    summary.cpuTemperatureC !== null ? `${Math.round(summary.cpuTemperatureC)}°C` : null,
    summary.loadAverage
      ? gt`Load ${{ values: summary.loadAverage.map((n) => n.toFixed(2)).join(" · ") }}`
      : null,
    gt`Logical CPUs ${{ count: snapshot.cpuCount }}`,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <ListSection title={gt`System`}>
      <Meter label="CPU" percent={cpuPercent} detail={cpuDetail} />
      <Meter
        label={gt`Memory`}
        percent={memory.usedPercent}
        detail={[
          `${formatBytes(memory.usedBytes)} / ${formatBytes(memory.totalBytes)}`,
          memory.cachedBytes !== null
            ? gt`Cached ${{ value: formatBytes(memory.cachedBytes) }}`
            : null,
        ]
          .filter(Boolean)
          .join(" · ")}
      />
      {swap ? (
        <Meter
          label={gt`Swap`}
          percent={swap.usedPercent}
          detail={`${formatBytes(swap.usedBytes)} / ${formatBytes(swap.totalBytes)}`}
        />
      ) : null}
      {gpus.length === 0 ? (
        <Meter label="GPU" percent={null} />
      ) : (
        gpus.map((gpu) => (
          <Meter
            key={gpu.key}
            label={gt`GPU · ${{ name: gpu.name }}`}
            percent={gpu.usedPercent}
            detail={[
              gpu.usedMemoryBytes !== null && gpu.totalMemoryBytes !== null
                ? `${formatBytes(gpu.usedMemoryBytes)} / ${formatBytes(gpu.totalMemoryBytes)}`
                : null,
              gpu.temperatureC != null ? `${Math.round(gpu.temperatureC)}°C` : null,
              gpu.powerWatts != null
                ? gpu.powerLimitWatts != null
                  ? `${Math.round(gpu.powerWatts)}W / ${Math.round(gpu.powerLimitWatts)}W`
                  : `${Math.round(gpu.powerWatts)}W`
                : null,
              gpu.fanSpeedPercent != null ? gt`Fan ${String(gpu.fanSpeedPercent)}%` : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          />
        ))
      )}
      <Meter
        label={gt`Disk`}
        percent={storage?.primary.usedPercent ?? null}
        detail={
          storage
            ? gt`${{ free: formatBytes(storage.primary.freeBytes) }} free of ${{ total: formatBytes(storage.primary.totalBytes) }}`
            : undefined
        }
      />
      {snapshot.uptimeSeconds !== undefined ? (
        <Text
          textRole="footnote"
          className="px-4 pb-4 text-foreground-muted"
        >{gt`Uptime ${{ time: formatWholeSecondsDuration(snapshot.uptimeSeconds * 1000, m) }}`}</Text>
      ) : null}
    </ListSection>
  );
}

function Storage({
  environmentId,
  summary,
  refresh,
}: {
  readonly environmentId: EnvironmentId;
  readonly summary: HostStorageSummary | null;
  readonly refresh: () => void;
}) {
  const gt = useGT();
  const canAnalyze = useAtomValue(
    serverEnvironment.startStorageAnalysis.permissionAtom(environmentId),
  );
  const [mount, setMount] = useState<string | null>(null);
  const m = useMessages();
  const mac =
    useEnvironments().presentationById.get(environmentId)?.serverConfig?.environment.platform.os ===
    "darwin";
  const [checked, setChecked] = useState<HostResourcesSnapshot | null>(null);
  const [checking, setChecking] = useState(false);
  const [issue, setIssue] = useState<string | null>(null);
  const checkAccess = async () => {
    setChecking(true);
    setIssue(null);
    const response = await executeAtomQuery(
      appAtomRegistry,
      serverEnvironment.hostResources({ environmentId, input: { includeStorage: true } }),
      { refresh: true, reportFailure: false },
    );
    setChecking(false);
    if (response._tag === "Success") setChecked(response.value);
    else setIssue(atomCommandFailureMessage(response, m));
  };
  const disks = (checked ? summarizeHostResources(checked).storage : summary)?.disks ?? [];
  const access = mac && canAnalyze && (
    <View className="gap-1">
      <Button
        size="compact"
        tone="text"
        label={checked ? gt`Recheck disk access` : gt`Check disk access`}
        loading={checking}
        onPress={() => void checkAccess()}
      />
      {issue ? (
        <Text className="px-4 text-danger-foreground" textRole="footnote">
          {issue}
        </Text>
      ) : checked ? (
        <Text className="px-4 text-foreground-muted" textRole="footnote">
          {checked.macFullDiskAccess === false
            ? gt`On the host Mac, enable Full Disk Access for the app running the server in System Settings → Privacy & Security → Full Disk Access.`
            : gt`Disk list refreshed.`}
        </Text>
      ) : null}
    </View>
  );
  const volume = disks.find((d) => d.mount === mount) ?? disks[0];
  if (canAnalyze && volume)
    return (
      <>
        {disks.length > 1 && (
          <View className="flex-row flex-wrap gap-2">
            {disks.map((d) => (
              <Chip
                key={d.mount}
                label={d.displayName}
                selected={d === volume}
                onPress={() => setMount(d.mount)}
              />
            ))}
          </View>
        )}
        <StorageAnalysis
          key={JSON.stringify([environmentId, volume.mount])}
          environmentId={environmentId}
          disks={disks}
          mount={volume.mount}
        >
          <Meter
            label={disks.length === 1 ? volume.displayName : gt`Disk used`}
            percent={volume.usedPercent}
            detail={gt`${{ free: formatBytes(volume.freeBytes) }} free of ${{ total: formatBytes(volume.totalBytes) }}`}
          />
          {access}
        </StorageAnalysis>
      </>
    );
  return (
    <>
      <View className="flex-row items-center justify-between gap-2 px-1">
        <Text className="font-t3-medium text-foreground">{gt`Disks`}</Text>
        <Button
          label={gt`Refresh`}
          icon="arrow.clockwise"
          size="compact"
          tone="text"
          onPress={refresh}
        />
      </View>
      {access}
      {disks.length === 0 ? (
        <Text className="text-foreground-muted">{gt`No volumes reported by this host.`}</Text>
      ) : null}
      {!canAnalyze ? (
        <Text className="text-foreground-muted">{gt`This connection cannot read files.`}</Text>
      ) : null}
      {disks.map((disk) => (
        <View key={disk.mount} className="border-t border-separator">
          <Meter
            label={disk.displayName}
            percent={disk.usedPercent}
            detail={gt`${{ free: formatBytes(disk.freeBytes) }} free of ${{ total: formatBytes(disk.totalBytes) }}`}
          />
          {disk.displayName !== disk.mount ? (
            <Text selectable textRole="footnote" className="px-4 pb-2 text-foreground-muted">
              {disk.mount}
            </Text>
          ) : null}
        </View>
      ))}
    </>
  );
}
