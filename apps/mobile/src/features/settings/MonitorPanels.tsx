import { useAtomValue } from "@effect/atom-react";
import type { SystemMonitorHistoryPoint } from "@t3tools/client-runtime/host-storage";
import {
  monitorMetrics,
  monitorInterval,
  monitorIntervals,
  monitorProcesses,
  changeProcessSort,
  defaultProcessSort,
  processColumns,
  processorGraphs,
  monitorGrid,
  type MonitorGraph,
} from "@t3tools/client-runtime/system-monitor";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import { useState } from "react";
import { msg, useMessages } from "gt-react-native";
import { View, ScrollView, Pressable } from "react-native";
import Svg, { Path } from "react-native-svg";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { serverEnvironment } from "../../state/server";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { appAtomRegistry } from "../../state/atom-registry";

function Graph({
  chart,
  color,
  mini = false,
}: {
  chart: MonitorGraph;
  color: string;
  mini?: boolean;
}) {
  return (
    <Svg width="100%" height="100%" viewBox="0 0 600 200" preserveAspectRatio="none">
      {!mini && <Path d={monitorGrid} stroke="#888888" strokeOpacity={0.3} fill="none" />}
      <Path d={chart.area} fill={color} fillOpacity={0.4} />
      <Path d={chart.line} stroke={color} strokeWidth={mini ? 9 : 3} fill="none" />
    </Svg>
  );
}

export function MonitorPanels({
  environmentId,
  snapshot,
  history,
  arch,
  processes,
  refreshSeconds,
  paused,
  onPause,
  refresh,
  onStorage,
}: {
  environmentId: EnvironmentId;
  snapshot: HostResourcesSnapshot;
  history: readonly SystemMonitorHistoryPoint[];
  arch: string | undefined;
  processes: boolean;
  refreshSeconds: number;
  paused: boolean;
  onPause: () => void;
  refresh: () => void;
  onStorage: () => void;
}) {
  const m = useMessages();
  const [metric, setMetric] = useState("cpu");
  const [perCore, setPerCore] = useState(false);
  const canUpdateSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(environmentId),
  );
  const handleSelectRefresh = (value: string) => {
    const parsed = monitorInterval(value);
    if (parsed) {
      void runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
        environmentId,
        input: { systemMonitorRefreshSeconds: parsed },
      });
    }
  };
  const { metrics, active, cpu } = monitorMetrics(snapshot, history, metric, arch, m);
  const modes = [
    { value: "overall", label: m(msg("Overall utilization")) },
    { value: "core", label: m(msg("Logical processors")) },
  ];

  return (
    <View className="gap-3">
      <View className="flex-row flex-wrap items-center justify-between border-b border-separator pb-1">
        <Text textRole="footnote" className="text-foreground-muted">
          {paused ? m(msg("Paused")) : m(msg`Live · ${{ seconds: refreshSeconds }}s`)}
        </Text>
        <Button
          size="compact"
          tone="text"
          label={paused ? m(msg("Resume")) : m(msg("Pause"))}
          onPress={onPause}
        />
        <Button
          size="compact"
          tone="text"
          label={m(msg("Refresh"))}
          disabled={paused}
          onPress={refresh}
        />
      </View>
      {canUpdateSettings && (
        <SegmentedControl
          size="compact"
          options={monitorIntervals}
          selected={String(refreshSeconds)}
          onSelect={handleSelectRefresh}
        />
      )}
      {processes ? (
        <Processes snapshot={snapshot} />
      ) : (
        <>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerClassName="gap-1"
          >
            {metrics.map((item) => (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: item.id === active.id }}
                key={item.id}
                className={
                  item.id === active.id ? "gap-1 rounded-md bg-subtle-strong p-2" : "gap-1 p-2"
                }
                onPress={() => setMetric(item.id)}
              >
                <View className="flex-row items-center gap-2">
                  <View className="h-5 w-9">
                    <Graph chart={item.chart} color={item.color} mini />
                  </View>
                  <Text
                    textRole="footnote"
                    numberOfLines={1}
                    className="max-w-40 font-t3-medium text-foreground"
                  >
                    {item.label}
                  </Text>
                </View>
                <Text className="text-foreground-muted tabular-nums" textRole="caption">
                  {item.readout}
                </Text>
              </Pressable>
            ))}
          </ScrollView>
          <View className="flex-row flex-wrap items-baseline justify-between gap-2">
            <Text className="text-2xl font-t3-medium text-foreground">{active.label}</Text>
            <Text textRole="footnote" className="shrink text-foreground-muted">
              {active.model}
            </Text>
          </View>
          {cpu && (
            <SegmentedControl
              size="compact"
              options={modes}
              selected={perCore ? "core" : "overall"}
              onSelect={(value) => setPerCore(value === "core")}
            />
          )}
          <View className="gap-1">
            <View className="flex-row justify-between">
              <Text textRole="caption" className="text-foreground-muted">
                {active.caption}
              </Text>
              <Text textRole="caption" className="text-foreground-muted">
                {active.chart.maximum}
              </Text>
            </View>
            {cpu && perCore ? (
              <View className="flex-row flex-wrap gap-y-2">
                {processorGraphs(snapshot, history, m).map((core) => (
                  <View className="w-1/2 px-1" key={core.id}>
                    <Text textRole="caption" className="text-foreground-muted">
                      {core.label}
                    </Text>
                    <View className="h-14">
                      <Graph chart={core.chart} color={active.color} />
                    </View>
                  </View>
                ))}
              </View>
            ) : (
              <View className="h-44">
                <Graph chart={active.chart} color={active.color} />
              </View>
            )}
            <View className="flex-row justify-between">
              <Text textRole="caption" className="text-foreground-muted">
                {m(msg("60 seconds"))}
              </Text>
              <Text textRole="caption" className="text-foreground-muted">
                0
              </Text>
            </View>
          </View>
          <View className="flex-row flex-wrap gap-y-3">
            {active.stats.map(({ label, value }) => (
              <View key={label} className="w-1/2">
                <Text textRole="footnote" className="text-foreground-muted">
                  {label}
                </Text>
                <Text className="text-xl text-foreground tabular-nums">{value}</Text>
              </View>
            ))}
          </View>
          <View className="gap-2 border-t border-separator pt-3">
            {active.specs.map(({ label, value }) => (
              <View key={label} className="flex-row justify-between gap-3">
                <Text className="shrink text-foreground-muted" textRole="footnote">
                  {label}
                </Text>
                <Text
                  className="shrink text-right text-foreground tabular-nums"
                  textRole="footnote"
                >
                  {value}
                </Text>
              </View>
            ))}
          </View>
          {active.id === "disk" && (
            <Button label={m(msg("Analyze storage"))} onPress={onStorage} tone="text" />
          )}
        </>
      )}
    </View>
  );
}
function Processes({ snapshot }: { snapshot: HostResourcesSnapshot }) {
  const m = useMessages();
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState(defaultProcessSort);
  const rows = monitorProcesses(snapshot, filter, sort);

  return (
    <View>
      <AppTextInput
        className="min-h-11 rounded-none border-0 border-b border-separator bg-transparent px-0 text-foreground"
        value={filter}
        onChangeText={setFilter}
        placeholder={m(msg("Filter by process name, user, or PID"))}
        autoCorrect={false}
        autoCapitalize="none"
      />
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerClassName="gap-4"
      >
        {processColumns.map(({ key, label }) => (
          <Pressable
            key={key}
            accessibilityRole="button"
            accessibilityState={{ selected: sort.key === key }}
            onPress={() => setSort(changeProcessSort(sort, key))}
            className="min-h-11 justify-center"
          >
            <Text
              textRole="footnote"
              className={
                sort.key === key ? "font-t3-medium text-foreground" : "text-foreground-muted"
              }
            >
              {m(label)}
              {sort.key === key ? (sort.descending ? " ↓" : " ↑") : ""}
            </Text>
          </Pressable>
        ))}
      </ScrollView>
      {!rows.length && (
        <Text className="py-4 text-foreground-muted">
          {filter ? m(msg("No matching processes")) : m(msg("No processes reported by this host."))}
        </Text>
      )}
      {rows.map((row) => (
        <View key={row.pid} className="flex-row items-center gap-2 border-t border-separator py-3">
          <View className="flex-1">
            <Text className="font-t3-medium text-foreground" numberOfLines={1}>
              {row.name}
            </Text>
            <Text textRole="caption" className="text-foreground-muted">
              {row.detail}
            </Text>
          </View>
          <Text className="text-foreground tabular-nums" textRole="footnote">
            {row.cpuPercent}
          </Text>
          <Text textRole="footnote" className="w-20 text-right text-foreground tabular-nums">
            {row.memoryBytes}
          </Text>
        </View>
      ))}
    </View>
  );
}
