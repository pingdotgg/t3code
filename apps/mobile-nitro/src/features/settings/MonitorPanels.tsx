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
import { useMemo, useState } from "react";
import { msg } from "gt-i18n";
import { Image, View, Text, ScrollView, ScrollViewContent } from "nitro-ui-renderer";
import { ImageLoader } from "nitro-ui-renderer/hybrids";
import { Button } from "../../ui/Button.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { SegmentedControl } from "../../ui/SegmentedControl.tsx";
import { serverEnvironment } from "../../state/server.ts";
import { useTheme } from "../../ui/theme.ts";
import { rasterizeSvg } from "../../ui/uikit.ts";
import { useMessages } from "../../i18n/messages.ts";
import { FieldRow } from "./controls.tsx";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { appAtomRegistry } from "../../state/registry.ts";

function Graph({
  chart,
  color,
  mini = false,
  core = false,
}: {
  chart: MonitorGraph;
  color: string;
  mini?: boolean;
  core?: boolean;
}) {
  const grid = mini
    ? ""
    : `<path d="${monitorGrid}" fill="none" stroke="#888888" stroke-opacity="0.3"/>`;
  const plot = chart.line
    ? `<path d="${chart.area}" fill="${color}" fill-opacity="0.4"/><path d="${chart.line}" stroke="${color}" stroke-width="${mini ? 9 : 3}" fill="none"/>`
    : "";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="200" viewBox="0 0 600 200">${grid}${plot}</svg>`;
  const size = mini ? 108 : core ? 360 : 900;
  const loader = useMemo(
    () => new ImageLoader(() => rasterizeSvg(svg, size), { allowCaching: false }),
    [svg, size],
  );
  if (mini && !plot) return null;
  return (
    <Image
      image={loader}
      resizeMode="stretch"
      layout={mini ? { height: 20, width: 36 } : { height: core ? 56 : 176, width: "100%" }}
    />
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

  const theme = useTheme();
  return (
    <View layout={{ gap: 12 }}>
      <View
        layout={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <Text fontSize={13} color={theme.secondary}>
          {paused ? m(msg("Paused")) : m(msg`Live · ${{ seconds: refreshSeconds }}s`)}
        </Text>
        <Button
          compact
          tone="text"
          label={paused ? m(msg("Resume")) : m(msg("Pause"))}
          onPress={onPause}
        />
        <Button compact tone="text" label={m(msg("Refresh"))} disabled={paused} onPress={refresh} />
      </View>
      {canUpdateSettings && (
        <SegmentedControl
          compact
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
            showsHorizontalScrollIndicator={false}
            contentInsetAdjustmentBehavior="never"
            layout={{ height: 62, flexDirection: "row" }}
          >
            <ScrollViewContent layout={{ flexDirection: "row", gap: 4 }}>
              {metrics.map((item) => (
                <Pressable
                  key={item.id}
                  layout={{ gap: 4, padding: 8, flexShrink: 0 }}
                  style={
                    item.id === active.id ? { background: theme.subtleStrong, cornerRadius: 6 } : {}
                  }
                  onPress={() => setMetric(item.id)}
                >
                  <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    <Graph chart={item.chart} color={item.color} mini />
                    <Text
                      fontSize={14}
                      fontWeight="medium"
                      numberOfLines={1}
                      layout={{ maxWidth: 160 }}
                      color={theme.foreground}
                    >
                      {item.label}
                    </Text>
                  </View>
                  <Text fontSize={12} color={theme.secondary}>
                    {item.readout}
                  </Text>
                </Pressable>
              ))}
            </ScrollViewContent>
          </ScrollView>
          <View
            layout={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
            }}
          >
            <Text fontSize={24} fontWeight="medium" color={theme.foreground} numberOfLines={0}>
              {active.label}
            </Text>
            {!!active.model && (
              <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
                {active.model}
              </Text>
            )}
          </View>
          {cpu && (
            <SegmentedControl
              compact
              options={modes}
              selected={perCore ? "core" : "overall"}
              onSelect={(value) => setPerCore(value === "core")}
            />
          )}
          <View layout={{ gap: 4 }}>
            <View layout={{ flexDirection: "row", justifyContent: "space-between" }}>
              <Text fontSize={12} color={theme.secondary}>
                {active.caption}
              </Text>
              <Text fontSize={12} color={theme.secondary}>
                {active.chart.maximum}
              </Text>
            </View>
            {cpu && perCore ? (
              <View layout={{ flexDirection: "row", flexWrap: "wrap", rowGap: 8 }}>
                {processorGraphs(snapshot, history, m).map((core) => (
                  <View layout={{ width: "50%", paddingHorizontal: 4 }} key={core.id}>
                    <Text fontSize={12} color={theme.secondary}>
                      {core.label}
                    </Text>
                    <Graph chart={core.chart} color={active.color} core />
                  </View>
                ))}
              </View>
            ) : (
              <Graph chart={active.chart} color={active.color} />
            )}
            <View layout={{ flexDirection: "row", justifyContent: "space-between" }}>
              <Text fontSize={12} color={theme.secondary}>
                {m(msg("60 seconds"))}
              </Text>
              <Text fontSize={12} color={theme.secondary}>
                0
              </Text>
            </View>
          </View>
          <View layout={{ flexDirection: "row", flexWrap: "wrap", rowGap: 12 }}>
            {active.stats.map(({ label, value }) => (
              <View key={label} layout={{ width: "50%", gap: 2 }}>
                <Text fontSize={14} color={theme.secondary}>
                  {label}
                </Text>
                <Text fontSize={20} color={theme.foreground}>
                  {value}
                </Text>
              </View>
            ))}
          </View>
          <View layout={{ height: 0.5 }} style={{ background: theme.separator }} />
          {active.specs.map(({ label, value }) => (
            <View
              key={label}
              layout={{ flexDirection: "row", justifyContent: "space-between", gap: 12 }}
            >
              <Text
                layout={{ flexShrink: 1 }}
                numberOfLines={0}
                color={theme.secondary}
                fontSize={14}
              >
                {label}
              </Text>
              <Text
                layout={{ flexShrink: 1 }}
                numberOfLines={0}
                color={theme.foreground}
                fontSize={14}
                textAlign="end"
              >
                {value}
              </Text>
            </View>
          ))}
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

  const theme = useTheme();
  return (
    <View>
      <FieldRow
        defaultValue=""
        onChange={setFilter}
        placeholder={m(msg("Filter by process name, user, or PID"))}
        verbatim
      />
      <ScrollView
        showsHorizontalScrollIndicator={false}
        contentInsetAdjustmentBehavior="never"
        layout={{ height: 44, flexDirection: "row" }}
      >
        <ScrollViewContent layout={{ flexDirection: "row", gap: 16 }}>
          {processColumns.map(({ key, label }) => (
            <Pressable
              key={key}
              onPress={() => setSort(changeProcessSort(sort, key))}
              layout={{ minHeight: 44, justifyContent: "center" }}
            >
              <Text fontSize={14} color={sort.key === key ? theme.foreground : theme.secondary}>
                {m(label)}
                {sort.key === key ? (sort.descending ? " ↓" : " ↑") : ""}
              </Text>
            </Pressable>
          ))}
        </ScrollViewContent>
      </ScrollView>
      {!rows.length && (
        <Text color={theme.secondary} fontSize={14}>
          {filter ? m(msg("No matching processes")) : m(msg("No processes reported by this host."))}
        </Text>
      )}
      {rows.map((row) => (
        <View key={row.pid}>
          <View layout={{ height: 0.5 }} style={{ background: theme.separator }} />
          <View
            layout={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 12 }}
          >
            <View layout={{ flex: 1, gap: 2 }}>
              <Text fontWeight="medium" fontSize={15} color={theme.foreground} numberOfLines={1}>
                {row.name}
              </Text>
              <Text fontSize={12} numberOfLines={0} color={theme.secondary}>
                {row.detail}
              </Text>
            </View>
            <Text color={theme.foreground} fontSize={14}>
              {row.cpuPercent}
            </Text>
            <Text fontSize={14} layout={{ width: 80 }} textAlign="end" color={theme.foreground}>
              {row.memoryBytes}
            </Text>
          </View>
        </View>
      ))}
    </View>
  );
}
