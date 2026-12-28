import type { HostProcessEntry, HostResourcesSnapshot } from "@t3tools/contracts/resourceTelemetry";
import { SYSTEM_MONITOR_REFRESH_SECONDS_OPTIONS } from "@t3tools/contracts/settings";
import { formatBytes } from "@t3tools/shared/formatBytes";
import { msg, type M } from "gt-i18n";
import {
  MONITOR_WINDOW_MS,
  appendSystemMonitorHistory,
  formatBytesPerSecond,
  summarizeHostResources,
  type SystemMonitorHistoryPoint,
} from "./hostStorage.ts";

export const monitorTabs = [
  { value: "overview", label: msg("Performance") },
  { value: "processes", label: msg("Processes") },
  { value: "storage", label: msg("Storage") },
  { value: "ports", label: msg("Servers and ports") },
] as const;
export type MonitorTab = (typeof monitorTabs)[number]["value"];

type History = readonly SystemMonitorHistoryPoint[];
export const emptyMonitor: { snapshot: HostResourcesSnapshot | null; history: History } = {
  snapshot: null,
  history: [],
};

export function updateMonitor(
  previous: typeof emptyMonitor,
  snapshot: HostResourcesSnapshot | null,
) {
  if (!snapshot || previous.snapshot?.sampledAt === snapshot.sampledAt) return previous;
  return { snapshot, history: appendSystemMonitorHistory(previous.history, snapshot) };
}

export function monitorInterval(value: string | null) {
  return SYSTEM_MONITOR_REFRESH_SECONDS_OPTIONS.find((seconds) => String(seconds) === value);
}

export const monitorIntervals = SYSTEM_MONITOR_REFRESH_SECONDS_OPTIONS.map((seconds) => ({
  value: String(seconds),
  label: `${seconds}s`,
}));

export function monitorTab(value: unknown) {
  return monitorTabs.find((item) => item.value === value)?.value;
}

export const monitorGrid =
  Array.from({ length: 21 }, (_, i) => `M${i * 30} 0V200`).join("") +
  Array.from({ length: 11 }, (_, i) => `M0 ${i * 20}H600`).join("");

// Position samples by host time so changing the polling interval never stretches the chart.
function graph(
  history: History,
  read: (point: SystemMonitorHistoryPoint) => number | null | undefined,
  rate = false,
) {
  const end = history.at(-1)?.sampledAt ?? 0;
  const values = history.map(read);
  const max = rate ? Math.max(1024, ...values.map((v) => v ?? 0)) : 100;
  const scale = rate ? 2 ** Math.ceil(Math.log2(max)) : max;
  let line = "",
    area = "",
    lastX = 0;
  let drawing = false;
  for (const [i, point] of history.entries()) {
    const value = values[i];
    if (value == null) {
      if (drawing) area += `L${lastX} 200Z`;
      drawing = false;
      continue;
    }
    const x = Math.round(600 * (1 - (end - point.sampledAt) / MONITOR_WINDOW_MS));
    const y = Math.round(200 * (1 - value / scale));
    const segment = `L${x} ${y}`;
    line += drawing ? segment : `M${x - 1} ${y}${segment}`;
    area += (drawing ? "" : `M${x} 200`) + segment;
    drawing = true;
    lastX = x;
  }
  if (drawing) area += `L${lastX} 200Z`;
  return { line, area, maximum: rate ? formatBytesPerSecond(scale) : "100%" };
}
export type MonitorGraph = ReturnType<typeof graph>;

export function processorGraphs(snapshot: HostResourcesSnapshot, history: History, m: M) {
  return (snapshot.cpuCores ?? []).map((usage, index) => ({
    id: index,
    label: m(msg`CPU ${{ index }} · ${{ percent: Math.round(usage * 100) }}%`),
    chart: graph(history, (point) => point.corePercents[index]),
  }));
}

function uptime(seconds: number) {
  const parts = [Math.floor(seconds / 3600) % 24, Math.floor(seconds / 60) % 60, seconds % 60];
  return [Math.floor(seconds / 86400), ...parts.map((n) => String(n).padStart(2, "0"))].join(":");
}
function pair(used: number, total: number) {
  const a = formatBytes(used),
    b = formatBytes(total);
  const [value, unit] = a.split(" ");
  return `${unit === b.split(" ")[1] ? value : a}/${b}`;
}
function temperature(c: number | null | undefined) {
  return c == null ? null : `${Math.round(c)}°C`;
}
function rows(...entries: [string, string | number | null | undefined][]) {
  return entries.flatMap(([label, value]) =>
    value == null ? [] : [{ label, value: String(value) }],
  );
}

export function monitorMetrics(
  snapshot: HostResourcesSnapshot,
  history: History,
  selected: string,
  arch: string | undefined,
  m: M,
) {
  const {
    cpuPercent,
    cpuFrequencyLabel,
    cpuTemperatureC,
    loadAverage,
    memory,
    swap,
    storage,
    diskIo,
    network,
    networkTotals,
    gpus,
  } = summarizeHostResources(snapshot);
  const unavailable = m(msg("Unavailable"));
  const utilization = m(msg("Utilization"));
  const capacity = m(msg("Capacity"));
  const temp = m(msg("Temperature"));
  const cpu = cpuPercent == null ? unavailable : `${cpuPercent}%`;
  const disks = storage?.disks ?? [];
  const disk = disks.length === 1 ? disks[0] : null;
  const read = diskIo ? formatBytesPerSecond(diskIo.readBytesPerSec) : unavailable;
  const write = diskIo ? formatBytesPerSecond(diskIo.writeBytesPerSec) : unavailable;
  const send = formatBytesPerSecond(networkTotals.txBytesPerSec);
  const receive = formatBytesPerSecond(networkTotals.rxBytesPerSec);
  const metrics = [
    {
      id: "cpu",
      label: "CPU",
      model: snapshot.cpuModel,
      color: "#38bdf8",
      caption: utilization,
      readout: [cpu, cpuFrequencyLabel].filter(Boolean).join(" · "),
      chart: graph(history, (p) => p.cpuPercent),
      stats: rows(
        [utilization, cpu],
        [m(msg("Speed")), cpuFrequencyLabel],
        [m(msg("Processes")), snapshot.processCount],
        [m(msg("Up time")), snapshot.uptimeSeconds == null ? null : uptime(snapshot.uptimeSeconds)],
      ),
      specs: rows(
        [m(msg("Logical processors")), snapshot.cpuCount],
        [m(msg("Architecture")), arch],
        [temp, temperature(cpuTemperatureC)],
        [m(msg("Running processes")), snapshot.runningProcessCount],
        [m(msg("Load average")), loadAverage?.map((n) => n.toFixed(2)).join(" · ")],
      ),
    },
    {
      id: "memory",
      label: m(msg("Memory")),
      model: formatBytes(memory.totalBytes),
      color: "#818cf8",
      caption: m(msg("Memory usage")),
      readout: `${pair(memory.usedBytes, memory.totalBytes)} (${memory.usedPercent}%)`,
      chart: graph(history, (p) => p.memoryPercent),
      stats: rows(
        [m(msg("In use")), formatBytes(memory.usedBytes)],
        [m(msg("Available")), formatBytes(memory.availableBytes)],
        [m(msg("Cached")), memory.cachedBytes == null ? null : formatBytes(memory.cachedBytes)],
        [m(msg("Swap")), swap ? formatBytes(swap.usedBytes) : null],
      ),
      specs: rows(
        [capacity, formatBytes(memory.totalBytes)],
        [utilization, `${memory.usedPercent}%`],
        [m(msg("Swap capacity")), swap ? formatBytes(swap.totalBytes) : null],
      ),
    },
    {
      id: "disk",
      label: disk ? m(msg`Disk 0 (${{ mount: disk.mount }})`) : m(msg("Disk")),
      model: disk?.displayName ?? m(msg("All drives")),
      color: "#34d399",
      caption: m(msg("Read + write")),
      readout: diskIo ? m(msg`R ${{ read }} · W ${{ write }}`) : unavailable,
      chart: graph(history, (p) => p.diskBps, true),
      stats: rows([m(msg("Read")), read], [m(msg("Write")), write]),
      specs: disks.length
        ? disks.map((d) => ({
            label: d.mount === d.displayName ? d.mount : `${d.displayName} (${d.mount})`,
            value: `${pair(d.usedBytes, d.totalBytes)} (${d.usedPercent}%)`,
          }))
        : rows([capacity, storage ? formatBytes(storage.primary.totalBytes) : null]),
    },
    {
      id: "network",
      label: m(msg("Network")),
      model: network.map((n) => n.iface).join(", "),
      color: "#f472b6",
      caption: m(msg("Send + receive")),
      readout: network.length ? m(msg`S ${{ send }} · R ${{ receive }}`) : unavailable,
      chart: graph(history, (p) => p.networkBps, true),
      stats: rows(
        [m(msg("Send")), network.length ? send : unavailable],
        [m(msg("Receive")), network.length ? receive : unavailable],
      ),
      specs: network.map((n) => ({
        label: n.iface,
        value: `↑ ${formatBytes(n.txTotalBytes)} · ↓ ${formatBytes(n.rxTotalBytes)}`,
      })),
    },
    ...gpus.map((gpu, i) => {
      const usage = gpu.usedPercent == null ? unavailable : `${gpu.usedPercent}%`;
      return {
        id: gpu.key,
        label: `GPU ${i}`,
        model: gpu.name,
        color: "#a78bfa",
        caption: utilization,
        readout: [usage, temperature(gpu.temperatureC)].filter(Boolean).join(" · "),
        chart: graph(history, (p) => p.gpuPercents.get(gpu.key)),
        stats: rows(
          [utilization, usage],
          ["VRAM", gpu.usedMemoryBytes == null ? null : formatBytes(gpu.usedMemoryBytes)],
          [temp, temperature(gpu.temperatureC)],
          [m(msg("Power")), gpu.powerWatts == null ? null : `${Math.round(gpu.powerWatts)} W`],
        ),
        specs: rows(
          [
            m(msg("VRAM capacity")),
            gpu.totalMemoryBytes == null ? null : formatBytes(gpu.totalMemoryBytes),
          ],
          [
            m(msg("Power limit")),
            gpu.powerLimitWatts == null ? null : `${Math.round(gpu.powerLimitWatts)} W`,
          ],
          [m(msg("Core clock")), gpu.clockCoreMhz == null ? null : `${gpu.clockCoreMhz} MHz`],
          [m(msg("Memory clock")), gpu.clockMemoryMhz == null ? null : `${gpu.clockMemoryMhz} MHz`],
          [
            m(msg("Fan")),
            gpu.fanSpeedPercent == null ? null : `${Math.round(gpu.fanSpeedPercent)}%`,
          ],
        ),
      };
    }),
  ];
  const active = metrics.find((metric) => metric.id === selected) ?? metrics[0]!;
  return { metrics, active, cpu: active.id === "cpu" && !!snapshot.cpuCores?.length };
}

export const processColumns = [
  { key: "name", label: msg("Name") },
  { key: "pid", label: msg("PID") },
  { key: "user", label: msg("User") },
  { key: "state", label: msg("State") },
  { key: "cpuPercent", label: msg("CPU %") },
  { key: "memoryBytes", label: msg("Memory") },
] as const;
type Column = (typeof processColumns)[number]["key"];
export type ProcessSort = { key: Column; descending: boolean };
export const defaultProcessSort: ProcessSort = { key: "cpuPercent", descending: true };
export function changeProcessSort(sort: ProcessSort, key: Column): ProcessSort {
  return {
    key,
    descending: key === sort.key ? !sort.descending : key === "cpuPercent" || key === "memoryBytes",
  };
}
export function monitorProcesses(
  snapshot: HostResourcesSnapshot,
  filter: string,
  sort: ProcessSort,
) {
  const needle = filter.trim().toLowerCase();
  return (snapshot.topProcesses ?? [])
    .filter(
      (p) =>
        !needle ||
        [p.name, p.pid, p.user, p.state].some((value) =>
          String(value ?? "")
            .toLowerCase()
            .includes(needle),
        ),
    )
    .sort((a, b) => {
      const x = a[sort.key] ?? "",
        y = b[sort.key] ?? "";
      const diff =
        typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
      return (sort.descending ? -diff : diff) || a.pid - b.pid;
    })
    .map(processRow);
}

function processRow(p: HostProcessEntry) {
  return {
    ...p,
    detail: [p.pid, p.user, p.state].filter((value) => value !== undefined).join(" · "),
    cpuPercent: `${p.cpuPercent.toFixed(1)}%`,
    memoryBytes: formatBytes(p.memoryBytes),
    user: p.user ?? "·",
    state: p.state ?? "·",
  };
}
