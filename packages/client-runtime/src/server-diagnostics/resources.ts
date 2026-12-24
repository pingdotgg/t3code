import type { BackgroundBooleanState } from "@t3tools/contracts/background";
import type {
  ResourceTelemetryAggregate,
  ResourceTelemetryHistory,
  ResourceTelemetryIoSemantics,
  ResourceTelemetrySnapshot,
  ResourceTelemetrySourceHealth,
  ResourceTelemetrySourceStatus,
} from "@t3tools/contracts/resourceTelemetry";
import * as Option from "effect/Option";
import { type M, mSource, msg } from "gt-i18n";

import {
  formatBytes,
  formatCpuPercent,
  formatCpuTime,
  formatDurationMicros,
  formatDurationSeconds,
  formatFixed,
  formatSamplingStatus,
  type FormattingLocale,
} from "./format.ts";
import { loadLabel } from "./overview.ts";
import { formatProcessName, processCategoryLabel } from "./processes.ts";
import {
  detailLines,
  type DiagnosticsRow,
  type DiagnosticsSection,
  type DiagnosticsText,
  SOURCE_TEXT,
} from "./rows.ts";

export const formatRate = (value: number, locale: FormattingLocale): string =>
  `${formatBytes(value, locale)}/s`;

export function booleanStateLabel(
  value: BackgroundBooleanState,
  labels: { readonly true: string; readonly false: string },
  resolve: M = mSource,
): string {
  return value === "unknown" ? resolve(msg("Unknown")) : labels[value];
}

/** Which bytes a process's counters mean, as operating systems differ. */
export function ioSemanticsLabel(
  semantics: ResourceTelemetryIoSemantics,
  resolve: M = mSource,
): string {
  switch (semantics) {
    case "storage":
      return resolve(msg("Storage bytes"));
    case "logical":
      return resolve(msg("Logical bytes"));
    case "all-io":
      return resolve(msg("All I/O bytes"));
    case "unavailable":
      return resolve(msg("Unavailable"));
  }
}

/** Whether the desktop app, or anything like it, reports on the machine itself. */
export const hasHostPowerSignal = ({ power }: ResourceTelemetrySnapshot): boolean =>
  power.onBattery !== "unknown" ||
  power.lowPowerMode !== "unknown" ||
  power.idle !== "unknown" ||
  power.locked !== "unknown" ||
  power.thermalState !== "unknown";

/** A monitor only the desktop app has, which a server without one reports as unavailable. */
export const isDesktopOnlySource = (health: ResourceTelemetrySourceHealth): boolean =>
  health.status === "unavailable" &&
  Option.exists(health.lastError, (error) => error.includes("'web' mode"));

function sourceStatusLabel(status: ResourceTelemetrySourceStatus, resolve: M): string {
  switch (status) {
    case "starting":
      return resolve(msg("Starting…"));
    case "healthy":
      return resolve(msg({ context: "a monitor that works" })`Running`);
    case "degraded":
      return resolve(msg({ context: "a monitor that partly works" })`Degraded`);
    case "unavailable":
      return resolve(msg("Unavailable"));
    case "stopped":
      return resolve(msg({ context: "a monitor that no longer runs" })`Stopped`);
  }
}

function thermalLabel(
  state: ResourceTelemetrySnapshot["power"]["thermalState"],
  resolve: M,
): string {
  switch (state) {
    case "unknown":
      return resolve(msg("Unknown"));
    case "nominal":
      return resolve(msg({ context: "how hot a computer is" })`Normal`);
    case "fair":
      return resolve(msg({ context: "how hot a computer is" })`Warm`);
    case "serious":
      return resolve(msg({ context: "how hot a computer is" })`Hot`);
    case "critical":
      return resolve(msg({ context: "how hot a computer is" })`Too hot`);
  }
}

function groupRow(
  key: string,
  title: string,
  group: ResourceTelemetryAggregate,
  text: DiagnosticsText,
): DiagnosticsRow {
  const { resolve, locale } = text;
  return {
    key,
    title,
    value: loadLabel(group.currentCpuPercent, group.currentRssBytes, text),
    detail: detailLines([
      [resolve(msg("CPU")), `${formatCpuPercent(group.currentCpuPercent, locale)}%`],
      [resolve(msg("Memory")), formatBytes(group.currentRssBytes, locale)],
      [resolve(msg("Processes")), String(group.processCount)],
      [resolve(msg("Read")), formatRate(group.ioReadBytesPerSecond, locale)],
      [resolve(msg("Write")), formatRate(group.ioWriteBytesPerSecond, locale)],
    ]),
  };
}

/** One environment's use of its machine right now. */
export function resourceSections(
  snapshot: ResourceTelemetrySnapshot,
  text: DiagnosticsText = SOURCE_TEXT,
): ReadonlyArray<DiagnosticsSection> {
  const { resolve, locale } = text;
  const { power, health } = snapshot;
  const { allT3 } = snapshot.groups;
  const speedLimit = Option.getOrNull(snapshot.speedLimitPercent);
  const monitorDetail = (source: ResourceTelemetrySourceHealth) =>
    Option.getOrElse(source.lastError, () => resolve(msg("No reported errors")));
  const attribution = [...snapshot.attribution.entries].sort(
    (left, right) =>
      right.logicalReadBytes +
      right.logicalWriteBytes -
      (left.logicalReadBytes + left.logicalWriteBytes),
  );
  return [
    {
      key: "now",
      title: resolve(msg({ context: "current resource use" })`Now`),
      rows: [
        {
          key: "cpu",
          title: resolve(msg("CPU")),
          value: `${formatCpuPercent(allT3.currentCpuPercent, locale)}%`,
        },
        {
          key: "memory",
          title: resolve(msg("Memory")),
          value: formatBytes(allT3.currentRssBytes, locale),
        },
        {
          key: "processes",
          title: resolve(msg("Processes")),
          value: String(allT3.processCount),
        },
        {
          key: "read",
          title: resolve(msg("Read")),
          value: formatRate(allT3.ioReadBytesPerSecond, locale),
        },
        {
          key: "write",
          title: resolve(msg("Write")),
          value: formatRate(allT3.ioWriteBytesPerSecond, locale),
        },
        ...(speedLimit === null
          ? []
          : [
              {
                key: "speed-limit",
                title: resolve(msg("CPU speed limit")),
                value: `${formatFixed(speedLimit, 0, locale)}%`,
              },
            ]),
      ],
    },
    {
      key: "groups",
      title: resolve(msg("Used by")),
      rows: [
        groupRow("backend", resolve(msg("Backend + agents")), snapshot.groups.backend, text),
        ...(snapshot.groups.electron.processCount === 0
          ? []
          : [groupRow("desktop", resolve(msg("Desktop")), snapshot.groups.electron, text)]),
        groupRow("monitor", resolve(msg("Monitor overhead")), snapshot.groups.monitor, text),
      ],
    },
    ...(hasHostPowerSignal(snapshot)
      ? [
          {
            key: "host",
            title: resolve(msg("Host state")),
            rows: [
              {
                key: "power",
                title: resolve(msg("Power source")),
                value: booleanStateLabel(
                  power.onBattery,
                  { true: resolve(msg("Battery")), false: resolve(msg("External power")) },
                  resolve,
                ),
              },
              {
                key: "low-power",
                title: resolve(msg("Low power mode")),
                value: booleanStateLabel(
                  power.lowPowerMode,
                  { true: resolve(msg("Enabled")), false: resolve(msg("Disabled")) },
                  resolve,
                ),
              },
              {
                key: "session",
                title: resolve(msg("Session")),
                value: power.suspended
                  ? resolve(msg("Suspended"))
                  : booleanStateLabel(
                      power.locked,
                      { true: resolve(msg("Locked")), false: resolve(msg("Unlocked")) },
                      resolve,
                    ),
              },
              {
                key: "thermal",
                title: resolve(msg("Thermal")),
                value: thermalLabel(power.thermalState, resolve),
              },
            ],
          },
        ]
      : []),
    {
      key: "app-io",
      title: resolve(msg("Instrumented application I/O")),
      footer: resolve(msg("Logical bytes by operation")),
      empty: resolve(msg("No instrumented application I/O has been recorded yet.")),
      rows: attribution.map((entry) => ({
        key: `${entry.component}:${entry.operation}`,
        title: entry.operation,
        value: formatBytes(entry.logicalReadBytes + entry.logicalWriteBytes, locale),
        line: entry.component,
        detail: detailLines([
          [resolve(msg("Component")), entry.component],
          [resolve(msg("Logical read")), formatBytes(entry.logicalReadBytes, locale)],
          [resolve(msg("Logical write")), formatBytes(entry.logicalWriteBytes, locale)],
          [resolve(msg("Count")), formatFixed(entry.count, 0, locale)],
          [resolve(msg("Time")), `${formatDurationSeconds(entry.durationMs / 1_000, locale)}s`],
        ]),
      })),
    },
    {
      key: "monitor",
      title: resolve(msg("Collection health")),
      footer: formatSamplingStatus(snapshot.sampleIntervalMs, locale, resolve),
      rows: [
        {
          key: "native",
          title: resolve(msg("Native process monitor")),
          value: sourceStatusLabel(health.native.status, resolve),
          detail: [
            monitorDetail(health.native),
            detailLines([
              [
                resolve(msg("Collection time")),
                formatDurationMicros(health.collectionDurationMicros, locale),
              ],
              [
                resolve(msg("Process scan")),
                resolve(
                  msg`${{ retained: health.retainedProcessCount }}/${{ scanned: health.scannedProcessCount }} retained`,
                ),
              ],
              [resolve(msg("Inaccessible")), String(health.inaccessibleProcessCount)],
              [
                resolve(msg("Sidecar")),
                Option.getOrElse(health.sidecarVersion, () => resolve(msg("Unavailable"))),
              ],
              [resolve(msg("Restarts")), String(health.restartCount)],
            ]),
          ].join("\n\n"),
        },
        ...(isDesktopOnlySource(health.desktop)
          ? []
          : [
              {
                key: "desktop",
                title: resolve(msg("Electron main process")),
                value: sourceStatusLabel(health.desktop.status, resolve),
                detail: monitorDetail(health.desktop),
              },
            ]),
      ],
    },
  ];
}

/** What used the most over the chosen period, processes that have exited included. */
export function historySection(
  history: ResourceTelemetryHistory,
  { resolve, locale }: DiagnosticsText = SOURCE_TEXT,
): DiagnosticsSection {
  return {
    key: "history-processes",
    title: resolve(msg("Most CPU time")),
    empty: resolve(msg("No retained process samples in this window.")),
    rows: [...history.topProcesses]
      .sort((left, right) => right.cpuTimeMs - left.cpuTimeMs)
      .map((process) => {
        const cpuTime = formatCpuTime(process.cpuTimeMs / 1_000, locale, resolve);
        return {
          key: `${process.identity.pid}:${process.identity.startTimeMs}`,
          title: formatProcessName(process),
          value: cpuTime,
          line: `${processCategoryLabel(process.category, resolve)} · PID ${process.identity.pid}`,
          detail: detailLines([
            [resolve(msg("CPU time")), cpuTime],
            [resolve(msg("Peak CPU")), `${formatCpuPercent(process.maxCpuPercent, locale)}%`],
            [resolve(msg("Peak memory")), formatBytes(process.peakRssBytes, locale)],
            [resolve(msg("Read")), formatBytes(process.ioReadBytes, locale)],
            [resolve(msg("Write")), formatBytes(process.ioWriteBytes, locale)],
            [resolve(msg("Samples")), String(process.sampleCount)],
          ]),
        };
      }),
  };
}

export type ResourceMeasure = "cpu" | "memory" | "disk";

/** The bars of one measure over the period, and its highest value in words. */
export function resourceChart(
  history: ResourceTelemetryHistory,
  measure: ResourceMeasure,
  { resolve, locale }: DiagnosticsText = SOURCE_TEXT,
): { readonly heights: ReadonlyArray<number>; readonly peak: string } {
  const values = history.buckets.map((bucket) =>
    measure === "cpu"
      ? bucket.avgCpuPercent
      : measure === "memory"
        ? bucket.maxRssBytes
        : bucket.ioReadBytes + bucket.ioWriteBytes,
  );
  const max = Math.max(1, ...values);
  const highest = Math.max(
    0,
    ...(measure === "cpu" ? history.buckets.map((bucket) => bucket.maxCpuPercent) : values),
  );
  return {
    // A bar that is not zero stays visible.
    heights: values.map((value) => (value <= 0 ? 0 : Math.max(0.02, value / max))),
    peak: resolve(
      msg`Peak ${{ value: measure === "cpu" ? `${formatCpuPercent(highest, locale)}%` : formatBytes(highest, locale) }}`,
    ),
  };
}
