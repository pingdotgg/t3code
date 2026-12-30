import { ButtonChip } from "../../ui/MenuChips.tsx";
// Adapted from Synara (https://github.com/Emanuele-web04/synara), MIT License. Copyright (c) 2026 Emanuele Di Pietro
import { executeAtomQuery, atomCommandFailureMessage } from "@t3tools/client-runtime/state/runtime";
import { useAtomValue } from "@effect/atom-react";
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
import { MonitorPanels } from "./MonitorPanels.tsx";
import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import { DEFAULT_SYSTEM_MONITOR_REFRESH_SECONDS } from "@t3tools/contracts/settings";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { formatWholeSecondsDuration } from "@t3tools/shared/orchestrationTimingCopy";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { msg } from "gt-i18n";
import { Component, type ReactNode, useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useAppForeground, useIsFocused } from "../../lib/screenState.ts";
import type { DetailRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { formatQueryError } from "../../state/forge.ts";
import { useOptionalAtomValue } from "../../state/optionalAtom.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { environmentThreadShells, projectAtomOrNone } from "../../state/threads.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { Button } from "../../ui/Button.tsx";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ThreadBuildHistory } from "../thread/ThreadBuildHistory.tsx";
import { ThreadProgressCard } from "../thread/ThreadProgressCard.tsx";
import { ThreadTaskCard } from "../thread/ThreadTaskCard.tsx";
import { SonyHomeTheater } from "./SonyHomeTheater.tsx";
import { EnvironmentDoctor } from "./EnvironmentDoctor.tsx";
import { ListeningPorts } from "./ListeningPorts.tsx";
import { ProviderLibrary } from "./ProviderLibrary.tsx";
import { StorageAnalysis } from "./StorageAnalysis.tsx";
import { Note, TextBlock } from "./controls.tsx";

class MonitorBoundary extends Component<
  { readonly children: ReactNode; readonly problem: string; readonly retry: string },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, info: { readonly componentStack?: string | null }) {
    void import("./crashLog.ts")
      .then(({ recordStartupCrash }) => recordStartupCrash(error, info.componentStack ?? undefined))
      .catch(() => undefined);
  }

  override render() {
    if (!this.state.failed) return this.props.children;
    return (
      <GroupedSection problem={this.props.problem}>
        <GroupedRow
          title={this.props.retry}
          icon="arrow.clockwise"
          onPress={() => this.setState({ failed: false })}
        />
      </GroupedSection>
    );
  }
}

export function SystemMonitorScreen() {
  const m = useMessages();
  const theme = useTheme();
  const params = (useRoute().params ?? {}) as DetailRoutes["SystemMonitor"];
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const hosts = [...presentations].filter(([, host]) => host.connection.phase === "connected");
  const [selected, setSelected] = useState<EnvironmentId | null | undefined>(params.environmentId);
  const [tab, setTab] = useState<MonitorTab | "doctor" | "library">(
    params.library ? "library" : params.ports ? "ports" : "overview",
  );
  const recovery = {
    problem: m(msg("Host resources are unavailable.")),
    retry: m(msg("Try again")),
  };
  const tools = [
    { value: "doctor", label: m(msg("Doctor")) },
    { value: "library", label: m(msg("AI tools")) },
  ] as const;
  const host =
    selected === undefined && hosts.length === 1 ? hosts[0] : hosts.find(([id]) => id === selected);
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("System")) }} />
      <ScrollPage
        key={host?.[0]}
        gap={16}
        paddingTop={16}
        paddingBottom={24}
        paddingHorizontal={16}
      >
        {!host ? (
          <GroupedSection title={m(msg("Select an environment"))}>
            {hosts.length === 0 ? (
              <TextBlock lines={[m(msg("No connected environments"))]} />
            ) : (
              hosts.map(([id, item]) => (
                <GroupedRow
                  key={id}
                  icon="desktopcomputer"
                  title={item.entry.target.label}
                  chevron
                  onPress={() => setSelected(id)}
                />
              ))
            )}
          </GroupedSection>
        ) : (
          <>
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
              <Pressable
                disabled={hosts.length === 1}
                layout={{ flex: 1, minHeight: 36, justifyContent: "center" }}
                onPress={() => {
                  setTab("overview");
                  setSelected(null);
                }}
              >
                <Text fontSize={15} fontWeight="medium" numberOfLines={1} color={theme.foreground}>
                  {host[1].entry.target.label}
                  {hosts.length > 1 ? " ▾" : ""}
                </Text>
              </Pressable>
              {tools.map(({ value, label }) => (
                <Pressable
                  key={value}
                  layout={{ minHeight: 36, justifyContent: "center" }}
                  onPress={() => setTab(value)}
                >
                  <Text fontSize={14} color={value === tab ? theme.primaryText : theme.secondary}>
                    {label}
                  </Text>
                </Pressable>
              ))}
            </View>
            <MonitorBoundary {...recovery}>
              <SegmentedControl
                compact
                options={monitorTabs.map(({ value, label }) => ({ value, label: m(label) }))}
                selected={tab === "doctor" || tab === "library" ? undefined : tab}
                onSelect={setTab}
              />
            </MonitorBoundary>
            {tab === "overview" && (
              <MonitorBoundary {...recovery}>
                <ThreadProgressCard
                  environmentId={host[0]}
                  onOpenThread={(threadId) =>
                    navigation.push("Thread", {
                      environmentId: host[0],
                      threadId: ThreadId.make(threadId),
                      title: "",
                      subtitle: "",
                    })
                  }
                />
              </MonitorBoundary>
            )}
            {tab === "overview" && (
              <MonitorBoundary {...recovery}>
                <SonyHomeTheater environmentId={host[0]} />
              </MonitorBoundary>
            )}
            <MonitorBoundary key={tab === "processes" ? "overview" : tab} {...recovery}>
              {tab === "doctor" ? (
                <EnvironmentDoctor key="doctor" environmentId={host[0]} />
              ) : tab === "ports" ? (
                <ListeningPorts
                  key="ports"
                  environmentId={host[0]}
                  threadId={params.environmentId === host[0] ? (params.threadId ?? null) : null}
                />
              ) : tab === "library" ? (
                <ProviderLibrary
                  key="library"
                  environmentId={host[0]}
                  onOpen={(threadId) =>
                    navigation.push("Thread", {
                      environmentId: host[0],
                      threadId,
                      title: "",
                      subtitle: "",
                    })
                  }
                />
              ) : (
                <HostResources
                  key="resources"
                  environmentId={host[0]}
                  storage={tab === "storage"}
                  processes={tab === "processes"}
                  arch={host[1].serverConfig?.environment?.platform?.arch}
                  onStorage={() => setTab("storage")}
                />
              )}
            </MonitorBoundary>
          </>
        )}
      </ScrollPage>
    </View>
  );
}

export function ThreadDetailsScreen() {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const threadRef = useRoute().params as DetailRoutes["ThreadDetails"];
  const { environmentId } = threadRef;
  const thread = useAtomValue(environmentThreadShells.quietThreadShellAtom(threadRef));
  const project = useAtomValue(projectAtomOrNone(environmentId, thread?.projectId));
  const label = useAtomValue(
    environmentPresentations.presentationsAtom,
    (hosts) => hosts.get(environmentId)?.entry.target.label,
  );
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar title={{ text: m(msg("Thread details")) }} />
      <ScrollPage gap={16} paddingTop={16} paddingBottom={24} paddingHorizontal={16}>
        {thread ? (
          <GroupedSection>
            <TextBlock
              title={thread.title}
              lines={[
                [label, project?.title, thread.branch].filter(Boolean).join("  ·  "),
                thread.worktreePath ?? project?.workspaceRoot,
              ]}
            />
          </GroupedSection>
        ) : null}
        <ThreadTaskCard threadRef={threadRef} details />
        <ThreadBuildHistory environmentId={environmentId} threadId={threadRef.threadId} />
        <HostResources environmentId={environmentId} />
        <GroupedSection>
          <GroupedRow
            icon="chart.bar.xaxis"
            title={m(msg("System monitor"))}
            subtitle={m(msg("Performance, processes, storage and ports"))}
            chevron
            onPress={() => navigation.push("SystemMonitor", { environmentId })}
          />
        </GroupedSection>
      </ScrollPage>
    </View>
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
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const detailed = !!onStorage;
  const [paused, setPaused] = useState(false);
  const [monitor, setMonitor] = useState(emptyMonitor);
  const foreground = useAppForeground();
  const focused = useIsFocused();
  const canRead = useEnvironmentScope(environmentId, AuthOrchestrationReadScope);
  const refreshSeconds = useAtomValue(
    environmentPresentations.presentationsAtom,
    (hosts) =>
      hosts.get(environmentId)?.serverConfig?.settings?.systemMonitorRefreshSeconds ??
      DEFAULT_SYSTEM_MONITOR_REFRESH_SECONDS,
  );
  const atom = storage
    ? serverEnvironment.hostResources({ environmentId, input: {} })
    : detailed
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
        });
  const result = useOptionalAtomValue(
    canRead && (storage || (focused && foreground && !paused)) ? atom : null,
  );
  const refresh = () => appAtomRegistry.refresh(atom);

  const sample = result && AsyncResult.getOrElse(result, () => null);
  const live = detailed && !storage;
  const current = updateMonitor(monitor, live ? sample : null);
  if (current !== monitor) setMonitor(current);
  const snapshot = live ? current.snapshot : sample;
  if (!canRead) return <Note>{m(msg("Host resources are unavailable."))}</Note>;
  if (!snapshot)
    return result?._tag === "Failure" ? (
      <GroupedSection problem={formatQueryError(result.cause, m)}>
        <GroupedRow title={m(msg("Try again"))} icon="arrow.clockwise" onPress={refresh} />
      </GroupedSection>
    ) : (
      <Note>{m(msg("Loading host resources…"))}</Note>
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
        refresh={refresh}
        onStorage={onStorage}
      />
    ) : (
      <Overview snapshot={snapshot} />
    );
  return (
    <View layout={{ gap: 16 }}>
      <Storage
        key={environmentId}
        environmentId={environmentId}
        summary={summarizeHostResources(snapshot).storage}
        refresh={refresh}
      />
      <GroupedSection>
        <GroupedRow
          icon="square.on.square"
          title={m(msg("Manage worktrees"))}
          subtitle={m(msg("Review branches and remove unused checkouts"))}
          chevron
          onPress={() =>
            navigation.push("ManageWorktrees", { targets: [{ environmentId, projectId: null }] })
          }
        />
      </GroupedSection>
    </View>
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
  const m = useMessages();
  const theme = useTheme();
  return (
    <View layout={{ gap: 8, paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 12 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <Text fontSize={16} color={theme.foreground} numberOfLines={0} layout={{ flex: 1 }}>
          {label}
        </Text>
        <Text fontSize={15} color={theme.secondary}>
          {percent === null ? m(msg("Unavailable")) : `${percent}%`}
        </Text>
      </View>
      {percent !== null ? (
        <View layout={{ height: 6 }} style={{ background: theme.subtleStrong, cornerRadius: 3 }}>
          <View
            layout={{ height: 6, width: `${percent}%` }}
            style={{ background: theme.primary, cornerRadius: 3 }}
          />
        </View>
      ) : null}
      {detail ? (
        <Text fontSize={14} numberOfLines={0} color={theme.secondary}>
          {detail}
        </Text>
      ) : null}
    </View>
  );
}

function Overview({ snapshot }: { snapshot: HostResourcesSnapshot }) {
  const m = useMessages();
  const summary = summarizeHostResources(snapshot);
  const { cpuPercent, memory, swap, gpus, storage } = summary;
  const cpuDetail = [
    snapshot.cpuModel,
    summary.cpuFrequencyLabel,
    summary.cpuTemperatureC !== null ? `${Math.round(summary.cpuTemperatureC)}°C` : null,
    summary.loadAverage
      ? m(msg`Load ${{ values: summary.loadAverage.map((n) => n.toFixed(2)).join(" · ") }}`)
      : null,
    m(msg`Logical CPUs ${{ count: snapshot.cpuCount }}`),
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <GroupedSection title={m(msg("System"))}>
      <Meter label="CPU" percent={cpuPercent} detail={cpuDetail} />
      <Meter
        label={m(msg("Memory"))}
        percent={memory.usedPercent}
        detail={[
          `${formatBytes(memory.usedBytes)} / ${formatBytes(memory.totalBytes)}`,
          memory.cachedBytes !== null
            ? m(msg`Cached ${{ value: formatBytes(memory.cachedBytes) }}`)
            : null,
        ]
          .filter(Boolean)
          .join(" · ")}
      />
      {swap ? (
        <Meter
          label={m(msg("Swap"))}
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
            label={m(msg`GPU · ${{ name: gpu.name }}`)}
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
              gpu.fanSpeedPercent != null ? m(msg`Fan ${String(gpu.fanSpeedPercent)}%`) : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          />
        ))
      )}
      <Meter
        label={m(msg("Disk"))}
        percent={storage?.primary.usedPercent ?? null}
        detail={
          storage
            ? m(
                msg`${{ free: formatBytes(storage.primary.freeBytes) }} free of ${{ total: formatBytes(storage.primary.totalBytes) }}`,
              )
            : undefined
        }
      />
      {snapshot.uptimeSeconds !== undefined ? (
        <TextBlock
          lines={[
            m(
              msg`Uptime ${{ time: formatWholeSecondsDuration(snapshot.uptimeSeconds * 1000, m) }}`,
            ),
          ]}
        />
      ) : null}
    </GroupedSection>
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
  const m = useMessages();
  const theme = useTheme();
  const canAnalyze = useAtomValue(
    serverEnvironment.startStorageAnalysis.permissionAtom(environmentId),
  );
  const [mount, setMount] = useState<string | null>(null);
  const mac = useAtomValue(
    environmentPresentations.presentationsAtom,
    (hosts) => hosts.get(environmentId)?.serverConfig?.environment?.platform?.os === "darwin",
  );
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
    <View layout={{ gap: 4 }}>
      <Button
        compact
        tone="text"
        label={checked ? m(msg("Recheck disk access")) : m(msg("Check disk access"))}
        disabled={checking}
        onPress={() => void checkAccess()}
      />
      {issue ? (
        <Note>{issue}</Note>
      ) : checked ? (
        <Note>
          {checked.macFullDiskAccess === false
            ? m(
                msg(
                  "On the host Mac, enable Full Disk Access for the app running the server in System Settings → Privacy & Security → Full Disk Access.",
                ),
              )
            : m(msg("Disk list refreshed."))}
        </Note>
      ) : null}
    </View>
  );
  const volume = disks.find((d) => d.mount === mount) ?? disks[0];
  if (canAnalyze && volume)
    return (
      <>
        {disks.length > 1 && (
          <View layout={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {disks.map((d) => (
              <ButtonChip
                key={d.mount}
                chip={{
                  id: d.mount,
                  label: d.displayName,
                  icon: "internaldrive",
                  active: d === volume,
                  onPress: () => setMount(d.mount),
                }}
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
            label={disks.length === 1 ? volume.displayName : m(msg("Disk used"))}
            percent={volume.usedPercent}
            detail={m(
              msg`${{ free: formatBytes(volume.freeBytes) }} free of ${{ total: formatBytes(volume.totalBytes) }}`,
            )}
          />
          {access}
        </StorageAnalysis>
      </>
    );
  return (
    <View layout={{ gap: 16 }}>
      <View
        layout={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <Text fontSize={16} color={theme.foreground}>
          {m(msg("Disks"))}
        </Text>
        <Button
          label={m(msg("Refresh"))}
          icon="arrow.clockwise"
          compact
          tone="text"
          onPress={refresh}
        />
      </View>
      {access}
      {disks.length === 0 ? <Note>{m(msg("No volumes reported by this host."))}</Note> : null}
      {!canAnalyze ? <Note>{m(msg("This connection cannot read files."))}</Note> : null}
      {disks.map((disk) => (
        <View key={disk.mount}>
          <View layout={{ height: 0.5 }} style={{ background: theme.separator }} />
          <Meter
            label={disk.displayName}
            percent={disk.usedPercent}
            detail={m(
              msg`${{ free: formatBytes(disk.freeBytes) }} free of ${{ total: formatBytes(disk.totalBytes) }}`,
            )}
          />
          {disk.displayName !== disk.mount ? <TextBlock lines={[disk.mount]} /> : null}
        </View>
      ))}
    </View>
  );
}
