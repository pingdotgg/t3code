import { Subscription, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  EnvironmentId,
  type HostPressure,
  type HostPressureLevel,
  HostResourcesSnapshot,
  WS_METHODS,
  worstHostPressureLevel,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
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
import { type Row, type Tone, usageRow } from "./UsageSection.ts";

// apps/web ThreadDetailsMachineLoad: CPU, memory and disk on the machine the thread runs on,
// colored by whether work there stalls.

const SAMPLE_INTERVAL = "5 seconds";

export const MachineLoadMessage = UiSchema.TaggedEnum({
  /** A fresh sample, or null while the machine is not connected. */
  ReceivedSample: { sample: Schema.NullOr(HostResourcesSnapshot) },
});
type MachineLoadMessage = typeof MachineLoadMessage.Type;

const toneOf = (level: HostPressureLevel | undefined): Tone =>
  level === "severe" ? "error" : level === "elevated" ? "warning" : null;

const percent = (fraction: number) => Math.round(Math.max(0, Math.min(1, fraction)) * 100);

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
  m: ReturnType<typeof messagesFor>,
  snapshot: HostResourcesSnapshot,
  pressure: HostPressure | undefined,
): ReadonlyArray<Row> {
  const usedMemory = snapshot.totalMemoryBytes - snapshot.availableMemoryBytes;
  const diskFree = snapshot.diskFreeBytes ?? null;
  const diskTotal = snapshot.diskTotalBytes ?? null;
  // CPU and storage stalls both slow work down, so the CPU row carries the worse of the two.
  const cpuTone =
    pressure === undefined
      ? null
      : toneOf(worstHostPressureLevel({ ...pressure, memory: "none", disk: "none" }));
  const cpuValue =
    snapshot.cpuUtilization === null
      ? m(msg("Unavailable"))
      : `${percent(snapshot.cpuUtilization)}%`;
  const memoryValue = `${formatBytes(usedMemory)} / ${formatBytes(snapshot.totalMemoryBytes)}`;
  const base = { tick: null, muted: true, opensUsage: false } as const;
  const rows: Array<Row> = [
    {
      ...base,
      key: "cpu",
      label: m(msg({ context: "machine load row label" })`CPU`),
      fill: snapshot.cpuUtilization === null ? null : percent(snapshot.cpuUtilization),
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
          : m(msg`Work waits for a free CPU or for the disk, so agents run slowly.`),
      ],
    },
    {
      ...base,
      key: "memory",
      label: m(msg({ context: "machine load row label" })`Memory`),
      fill: snapshot.totalMemoryBytes > 0 ? percent(usedMemory / snapshot.totalMemoryBytes) : null,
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
  if (diskFree !== null && diskTotal !== null && diskTotal > 0) {
    const diskValue = m(msg`${{ free: formatBytes(diskFree) }} free`);
    rows.push({
      ...base,
      key: "disk",
      label: m(msg({ context: "machine load row label" })`Disk`),
      fill: percent((diskTotal - diskFree) / diskTotal),
      tone: toneOf(pressure?.disk),
      value: diskValue,
      ariaValue: diskValue,
      tooltip: [m(msg`Where T3 Code keeps its data and worktrees`)],
    });
  }
  return rows;
}

export const MachineLoadSection = Html.component({
  name: "ThreadDetailsMachineLoad",
  props: Schema.Struct({ environmentId: EnvironmentId }),
  model: Schema.Struct({ sample: Schema.NullOr(HostResourcesSnapshot) }),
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
  init: () => ({ sample: null }),
  update: {
    ReceivedSample: ($, { sample }) => $.evolve({ sample }),
  },
  subscriptions: ({ props }) => [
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
          .class("grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs")
          .children(
            machineLoadRows(m, model.sample, pressure).map((row) =>
              usageRow<MachineLoadMessage>(h, m, row),
            ),
          ),
      );
  },
});
