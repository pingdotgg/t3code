import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import * as HtmlSubscription from "effect/ui/html/HtmlSubscription";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  type HostPressure,
  type HostPressureLevel,
  HostResourcesSnapshot,
} from "@t3tools/contracts/resourceTelemetry";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg, plural, part } from "gt-i18n";

import { I18n } from "../../../i18n/I18n.ts";
import { messagesFor } from "../../../i18n/messages.ts";
import { LiveServerConfig } from "../../../queries/LiveServerConfig.ts";
import * as Environments from "../../../services/Environments.ts";
import * as EnvironmentServices from "../../../services/EnvironmentServices.ts";
import * as T3Rpc from "../../../services/T3Rpc.ts";
import { formatBytes } from "../../settings/DataFormat.ts";
import { SECTION, SECTION_RULE } from "../detailsStyles.ts";
import {
  type HostStorageSummary,
  percentOf,
  summarizeHostStorage,
} from "@t3tools/client-runtime/host-storage";
import { type Row, type StorageTooltip, type Tone, usageRow } from "./UsageSection.ts";

// apps/web ThreadDetailsMachineLoad: CPU, memory and disk on the machine the thread runs on,
// colored by whether work there stalls.

const SAMPLE_INTERVAL = "5 seconds";

export const MachineLoadMessage = UiSchema.TaggedEnum({
  /** A fresh sample, or null while the machine is not connected. */
  ReceivedSample: { sample: Schema.NullOr(HostResourcesSnapshot) },
  ChangedPageVisibility: { visible: Schema.Boolean },
});
type MachineLoadMessage = typeof MachineLoadMessage.Type;

const toneOf = (level: HostPressureLevel | undefined): Tone =>
  level === "severe" ? "error" : level === "elevated" ? "warning" : null;

type M = ReturnType<typeof messagesFor>;

/** apps/web's DiskTooltip: any pressure warning, the storage summary, and each disk past one. */
function storageTooltip(
  m: M,
  storage: HostStorageSummary,
  diskPressure: HostPressureLevel | undefined,
  pressureFreeBytes: number | null | undefined,
): StorageTooltip {
  const diskCount = storage.disks.length;
  const onlyDisk = diskCount === 1 ? storage.disks[0] : undefined;
  const warningFreeBytes =
    storage.primarySource === "t3"
      ? pressureFreeBytes != null
        ? Math.min(storage.primary.freeBytes, pressureFreeBytes)
        : storage.primary.freeBytes
      : (pressureFreeBytes ?? null);
  const warningFree = warningFreeBytes === null ? null : formatBytes(warningFreeBytes);
  const singleDiskMatchesGauge =
    onlyDisk !== undefined &&
    (storage.primarySource === "disks" ||
      (onlyDisk.totalBytes === storage.primary.totalBytes &&
        onlyDisk.freeBytes === storage.primary.freeBytes));
  const showDiskBreakdown = diskCount > 1 || (diskCount === 1 && !singleDiskMatchesGauge);
  const primaryFree = formatBytes(storage.primary.freeBytes);
  const primaryTotal = formatBytes(storage.primary.totalBytes);
  const combined = diskCount > 1 ? storage.combined : null;
  const summary =
    combined !== null
      ? {
          headline: m(
            msg`${{ free: formatBytes(combined.freeBytes) }} free across ${plural(
              { count: diskCount },
              {
                one: part`${{ count: diskCount }} disk`,
                other: part`${{ count: diskCount }} disks`,
              },
            )}`,
          ),
          detail: m(
            msg`${{ used: formatBytes(combined.usedBytes) }} / ${{ total: formatBytes(combined.totalBytes) }} used (${{ percent: combined.usedPercent }}%)`,
          ),
        }
      : singleDiskMatchesGauge && onlyDisk !== undefined
        ? {
            headline: m(msg`${{ free: primaryFree }} free of ${{ total: primaryTotal }}`),
            detail: m(
              msg`${{ percent: storage.primary.usedPercent }}% used · 1 disk · ${{ name: onlyDisk.displayName }}`,
            ),
          }
        : {
            headline: m(msg`${{ free: primaryFree }} free of ${{ total: primaryTotal }}`),
            detail: m(msg`${{ percent: storage.primary.usedPercent }}% used`),
          };
  const warning =
    diskPressure === "severe"
      ? {
          tone: "error" as const,
          lines: [
            warningFree !== null
              ? m(msg`Almost out of disk space · ${{ free: warningFree }} free`)
              : m(msg`Almost out of disk space`),
            m(msg`Agents fail once the disk is full. Free space or remove unused worktrees.`),
          ],
        }
      : diskPressure === "elevated"
        ? {
            tone: "warning" as const,
            lines: [
              warningFree !== null
                ? m(msg`Running low on disk space · ${{ free: warningFree }} free`)
                : m(msg`Running low on disk space`),
            ],
          }
        : null;
  return {
    warning,
    ...summary,
    disks: showDiskBreakdown
      ? storage.disks.map((disk) => ({
          key: disk.mount,
          name: disk.displayName,
          t3: disk.isT3Storage,
          usage: `${formatBytes(disk.usedBytes)} / ${formatBytes(disk.totalBytes)}`,
          percent: `${disk.usedPercent}%`,
        }))
      : [],
  };
}

/**
 * The machine's resources every few seconds while it is connected. A disconnect sends null, so
 * the last sample from before it never shows as current; the next one comes after reconnecting.
 */
const samples = (environmentId: EnvironmentId) =>
  Stream.unwrap(
    Effect.map(Environments.Environments, (environments) =>
      environments.entries.pipe(
        Stream.map((entries) =>
          entries.some(
            (entry) => entry.environmentId === environmentId && entry.phase === "connected",
          ),
        ),
        Stream.changes,
        Stream.switchMap((connected) =>
          connected
            ? Stream.tick(SAMPLE_INTERVAL).pipe(
                Stream.mapEffect(() =>
                  Effect.flatMap(T3Rpc.T3Rpc, (rpc) => rpc.client).pipe(
                    Effect.flatMap((client) => client[WS_METHODS.serverGetHostResources]({})),
                    Effect.timeout(SAMPLE_INTERVAL),
                    EnvironmentServices.inEnvironment(environmentId),
                    Effect.option,
                  ),
                ),
                Stream.filter(Option.isSome),
                Stream.map((sample) => sample.value),
              )
            : Stream.succeed(null),
        ),
        Stream.map((sample) => MachineLoadMessage.ReceivedSample({ sample })),
      ),
    ),
  ).pipe(Stream.catchCause(() => Stream.empty));

export function machineLoadRows(
  m: M,
  snapshot: HostResourcesSnapshot,
  pressure: HostPressure | undefined,
): ReadonlyArray<Row> {
  const usedMemory = snapshot.totalMemoryBytes - snapshot.availableMemoryBytes;
  const storage = summarizeHostStorage(snapshot);
  const cpuTone = toneOf(pressure?.cpu);
  const ioTone = toneOf(pressure?.io);
  const cpuValue =
    snapshot.cpuUtilization === null
      ? m(msg("Unavailable"))
      : `${percentOf(snapshot.cpuUtilization)}%`;
  const memoryValue = `${formatBytes(usedMemory)} / ${formatBytes(snapshot.totalMemoryBytes)}`;
  const base = { tick: null, muted: true, opensUsage: false } as const;
  const rows: Array<Row> = [
    {
      ...base,
      key: "cpu",
      label: m(msg({ context: "machine load row label" })`CPU`),
      fill: snapshot.cpuUtilization === null ? null : percentOf(snapshot.cpuUtilization),
      tone: cpuTone,
      value: cpuValue,
      ariaValue: cpuValue,
      tooltip: [
        cpuTone === null
          ? m(
              msg`${plural(
                { count: snapshot.cpuCount },
                {
                  one: part`${{ count: snapshot.cpuCount }} CPU`,
                  other: part`${{ count: snapshot.cpuCount }} CPUs`,
                },
              )}`,
            )
          : m(msg`Some tasks are waiting for a free CPU.`),
      ],
    },
    {
      ...base,
      key: "memory",
      label: m(msg({ context: "machine load row label" })`Memory`),
      fill:
        snapshot.totalMemoryBytes > 0 ? percentOf(usedMemory / snapshot.totalMemoryBytes) : null,
      tone: toneOf(pressure?.memory),
      value: memoryValue,
      ariaValue: memoryValue,
      tooltip: [
        pressure?.memory === undefined || pressure.memory === "none"
          ? m(msg`${{ available: formatBytes(snapshot.availableMemoryBytes) }} available`)
          : m(msg`Agents keep waiting while the system frees up memory.`),
      ],
    },
  ];
  if (storage !== null) {
    const { primary } = storage;
    rows.push({
      ...base,
      key: "disk",
      label: m(msg({ context: "machine load row label" })`Disk`),
      fill: primary.usedPercent,
      tone: toneOf(pressure?.disk),
      value: `${formatBytes(primary.usedBytes)} / ${formatBytes(primary.totalBytes)}`,
      ariaValue: m(
        msg`${{ used: formatBytes(primary.usedBytes) }} of ${{ total: formatBytes(primary.totalBytes) }} used, ${{ free: formatBytes(primary.freeBytes) }} free`,
      ),
      tooltip: [],
      storage: storageTooltip(m, storage, pressure?.disk, pressure?.diskFreeBytes),
    });
  }
  if (ioTone !== null) {
    const ioValue =
      ioTone === "error"
        ? m(msg({ context: "disk I/O wait time" })`High wait time`)
        : m(msg({ context: "disk I/O wait time" })`Elevated wait time`);
    rows.push({
      ...base,
      key: "io",
      label: m(msg({ context: "machine load row label" })`Disk I/O`),
      fill: null,
      tone: ioTone,
      value: ioValue,
      ariaValue: ioValue,
      tooltip: [m(msg`Some tasks are waiting for disk reads or writes.`)],
    });
  }
  return rows;
}

export const MachineLoadSection = Html.component({
  name: "ThreadDetailsMachineLoad",
  props: Schema.Struct({ environmentId: EnvironmentId }),
  // Sampling stops while the tab is hidden, as apps/web's machine load stops polling.
  model: Schema.Struct({ sample: Schema.NullOr(HostResourcesSnapshot), visible: Schema.Boolean }),
  message: MachineLoadMessage,
  reads: { i18n: I18n },
  queries: {
    config: {
      query: LiveServerConfig,
      args: ({ props }) => ({ environmentId: props.environmentId }),
      restore: false,
    },
  },
}).make({
  init: () => ({ sample: null, visible: true }),
  update: {
    ReceivedSample: ($, { sample }) => $.evolve({ sample }),
    ChangedPageVisibility: ($, { visible }) => $.evolve({ visible }),
  },
  subscriptions: ({ props, model }) => [
    HtmlSubscription.onVisibility((visible) =>
      MachineLoadMessage.ChangedPageVisibility({ visible }),
    ),
    model.visible &&
      Subscription.make("host-resources", props.environmentId, () => samples(props.environmentId)),
  ],
  view: (h, model) => {
    if (model.sample === null) return h.div.class("contents");
    const m = messagesFor(h.reads.i18n.locale);
    const pressure = Option.getOrUndefined(AsyncResult.value(h.queries.config))?.hostPressure;
    return h.section
      .attr("aria-label", m(msg("Machine load")))
      .attr("data-thread-details-compact-rows", "")
      .class(SECTION, SECTION_RULE)
      .children(
        h.div
          .class("grid grid-cols-[auto_minmax(1.5rem,1fr)_auto] gap-x-3 text-xs")
          .children(
            machineLoadRows(m, model.sample, pressure).map((row) =>
              usageRow<MachineLoadMessage>(h, m, row),
            ),
          ),
      );
  },
});
