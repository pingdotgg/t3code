import { useAtomValue } from "@effect/atom-react";
import { refereeOverview } from "@t3tools/client-runtime/state/referee";
import {
  type EnvironmentId,
  type HostPressureLevel,
<<<<<<< HEAD
  REFEREE_MODE_AUTO_COMMAND,
  type RefereeAbsent,
  type RefereePresent,
  type RefereeStatus,
||||||| 163c174803
=======
  type HostResourcesSnapshot,
>>>>>>> 48308f146c
  worstHostPressureLevel,
} from "@t3tools/contracts";
<<<<<<< HEAD
import { useGT } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import { useState } from "react";
||||||| 163c174803
import { useGT } from "gt-react";
import { useState } from "react";
=======
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT, plural, part } from "gt-react";
import { use, useState, useSyncExternalStore } from "react";
>>>>>>> 48308f146c

import { formatBytes } from "../../lib/formatBytes";
<<<<<<< HEAD
import { refereeStatusAtomFamily } from "../../rpc/referee";
import { useServerConfigs } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
||||||| 163c174803
import { useServerConfigs } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
=======
import { environmentHostPressureAtom, environmentPresentations } from "../../state/presentation";
>>>>>>> 48308f146c
import { serverEnvironment } from "../../state/server";
<<<<<<< HEAD
import { CommandBlock } from "../CommandBlock";
import { useRefereeModeLabel } from "./refereeCopy";
||||||| 163c174803
=======
import { HiddenThreadContext } from "./backgroundThread";
import {
  type HostStorageSummary,
  percentOf,
  summarizeHostStorage,
} from "./ThreadDetailsMachineLoad.logic";
>>>>>>> 48308f146c
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { UsageRow, type UsageTone } from "./ThreadDetailsUsage";

const IDLE_HOST_RESOURCES_ATOM = Atom.make(
  AsyncResult.initial<HostResourcesSnapshot, never>(),
).pipe(Atom.withLabel("thread-details:machine-load:idle"));

function subscribeDocumentVisibility(onStoreChange: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", onStoreChange);
  return () => document.removeEventListener("visibilitychange", onStoreChange);
}

function readDocumentVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

const readServerDocumentVisible = () => true;

const toneOf = (level: HostPressureLevel | undefined): UsageTone =>
  level === "severe" ? "error" : level === "elevated" ? "warning" : null;

function DiskTooltip({
  storage,
  diskPressure,
  pressureFreeBytes,
}: {
  readonly storage: HostStorageSummary;
  readonly diskPressure: HostPressureLevel | undefined;
  readonly pressureFreeBytes: number | null | undefined;
}) {
  const gt = useGT();
  const primaryFree = formatBytes(storage.primary.freeBytes);
  const primaryTotal = formatBytes(storage.primary.totalBytes);
  const totalUsed = formatBytes(storage.usedAllBytes);
  const totalCapacity = formatBytes(storage.totalAllBytes);
  const totalFree = formatBytes(storage.freeAllBytes);
  const diskCount = storage.disks.length;
  const hasWarning = diskPressure === "severe" || diskPressure === "elevated";
  const warningFreeBytes =
    storage.primarySource === "t3"
      ? pressureFreeBytes != null
        ? Math.min(storage.primary.freeBytes, pressureFreeBytes)
        : storage.primary.freeBytes
      : (pressureFreeBytes ?? null);
  const warningFree = warningFreeBytes === null ? null : formatBytes(warningFreeBytes);
  const singleDiskMatchesGauge =
    diskCount === 1 &&
    (storage.primarySource === "disks" ||
      (storage.disks[0]!.totalBytes === storage.primary.totalBytes &&
        storage.disks[0]!.freeBytes === storage.primary.freeBytes));
  const showDiskBreakdown = diskCount > 1 || (diskCount === 1 && !singleDiskMatchesGauge);

  let summaryHeadline: string;
  let summaryDetail: string;
  if (diskCount > 1) {
    summaryHeadline = gt`${{ free: totalFree }} free across ${plural(
      { count: diskCount },
      {
        one: part`${{ count: diskCount }} disk`,
        other: part`${{ count: diskCount }} disks`,
      },
    )}`;
    summaryDetail = gt`${{ used: totalUsed }} / ${{ total: totalCapacity }} used (${{ percent: storage.allUsedPercent }}%)`;
  } else if (singleDiskMatchesGauge) {
    summaryHeadline = gt`${{ free: totalFree }} free of ${{ total: totalCapacity }}`;
    summaryDetail = gt`${{ percent: storage.allUsedPercent }}% used · 1 disk · ${{ name: storage.disks[0]!.displayName }}`;
  } else {
    summaryHeadline = gt`${{ free: primaryFree }} free of ${{ total: primaryTotal }}`;
    summaryDetail = gt`${{ percent: storage.primary.usedPercent }}% used`;
  }

  return (
    <>
      {diskPressure === "severe" ? (
        <>
          <span className="text-error-foreground">
            {warningFree !== null
              ? gt`Almost out of disk space · ${{ free: warningFree }} free`
              : gt`Almost out of disk space`}
          </span>
          <span className="text-muted-foreground">
            {gt`Agents fail once the disk is full. Free space or remove unused worktrees.`}
          </span>
        </>
      ) : diskPressure === "elevated" ? (
        <span className="text-warning-foreground">
          {warningFree !== null
            ? gt`Running low on disk space · ${{ free: warningFree }} free`
            : gt`Running low on disk space`}
        </span>
      ) : null}
      <div
        className={
          hasWarning
            ? "mt-1.5 flex flex-col gap-0.5 border-t border-border/60 pt-1.5"
            : "flex flex-col gap-0.5"
        }
      >
        <span className="text-foreground">{summaryHeadline}</span>
        <span className="text-muted-foreground">{summaryDetail}</span>
      </div>
      {showDiskBreakdown ? (
        <div className="mt-1.5 grid grid-cols-[minmax(0,1fr)_auto_auto] items-baseline gap-x-3 gap-y-0.5 border-t border-border/60 pt-1.5 tabular-nums">
          {storage.disks.map((disk) => (
            <div key={disk.mount} className="col-span-3 grid grid-cols-subgrid items-baseline">
              <span className="flex min-w-0 items-baseline gap-1.5">
                <span className="truncate text-foreground">{disk.displayName}</span>
                {disk.isT3Storage ? (
                  <span className="shrink-0 text-3xs text-muted-foreground">T3</span>
                ) : null}
              </span>
              <span className="whitespace-nowrap text-end text-foreground/80">
                {`${formatBytes(disk.usedBytes)} / ${formatBytes(disk.totalBytes)}`}
              </span>
              <span className="whitespace-nowrap text-end text-muted-foreground">
                {`${disk.usedPercent}%`}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}

/** CPU, memory, disk and the dispatch referee on the machine the thread runs on. */
export function ThreadDetailsMachineLoad({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const hiddenThread = use(HiddenThreadContext);
  const documentVisible = useSyncExternalStore(
    subscribeDocumentVisibility,
    readDocumentVisible,
    readServerDocumentVisible,
  );
  const pollingActive = !hiddenThread && documentVisible;
  const result = useAtomValue(
    pollingActive
      ? serverEnvironment.liveHostResources({ environmentId, input: {} })
      : IDLE_HOST_RESOURCES_ATOM,
  );
  const pressure = useAtomValue(environmentHostPressureAtom, (pressures) =>
    pressures.get(environmentId),
  );
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) => presentations.get(environmentId)?.connection.phase === "connected",
  );
  // A reconnecting query keeps its last sample, also briefly after it reconnects. Live gauges
  // stay hidden until a sample newer than the one held when the connection dropped arrives.
  const sample = result._tag === "Success" ? result.value : null;
  const [staleSample, setStaleSample] = useState<typeof sample>(null);
  if (!connected && sample !== null && sample !== staleSample) setStaleSample(sample);
  const refereeResult = useAtomValue(refereeStatusAtomFamily({ environmentId, input: {} }));
  const referee = refereeResult._tag === "Success" ? refereeResult.value : null;
  const [staleReferee, setStaleReferee] = useState<typeof referee>(null);
  if (!connected && referee !== null && referee !== staleReferee) setStaleReferee(referee);
  if (!connected || sample === null || sample === staleSample) return null;
  const snapshot = sample;
  const liveReferee = referee === staleReferee ? null : referee;
  const usedMemory = snapshot.totalMemoryBytes - snapshot.availableMemoryBytes;
  const storage = summarizeHostStorage(snapshot);
  // CPU and storage stalls both slow work down, so the CPU row carries the worse of the two.
  const cpuTone =
    pressure === undefined
      ? null
      : toneOf(worstHostPressureLevel({ ...pressure, memory: "none", disk: "none" }));
  return (
    <ThreadDetailsSection
      headingId="thread-details-machine-load-heading"
      title={gt`Machine load`}
      showHeading={false}
      data-thread-details-compact-rows
    >
      <div className="grid grid-cols-[auto_minmax(1.5rem,1fr)_auto] gap-x-3 text-xs">
        <UsageRow
          label={gt({ context: "machine load row label" })`CPU`}
          fill={snapshot.cpuUtilization === null ? null : percentOf(snapshot.cpuUtilization)}
          tone={cpuTone}
          muted
          value={
            snapshot.cpuUtilization === null
              ? gt`Unavailable`
              : `${percentOf(snapshot.cpuUtilization)}%`
          }
          tooltip={
            <span className="text-foreground">
              {cpuTone === null
                ? gt`${plural(
                    { count: snapshot.cpuCount },
                    {
                      one: part`${{ count: snapshot.cpuCount }} CPU`,
                      other: part`${{ count: snapshot.cpuCount }} CPUs`,
                    },
                  )}`
                : gt`Work waits for a free CPU or for the disk, so agents run slowly.`}
            </span>
          }
        />
        <UsageRow
          label={gt({ context: "machine load row label" })`Memory`}
          fill={
            snapshot.totalMemoryBytes > 0 ? percentOf(usedMemory / snapshot.totalMemoryBytes) : null
          }
          tone={toneOf(pressure?.memory)}
          muted
          value={`${formatBytes(usedMemory)} / ${formatBytes(snapshot.totalMemoryBytes)}`}
          tooltip={
            <span className="text-foreground">
              {pressure?.memory === undefined || pressure.memory === "none"
                ? gt`${{ available: formatBytes(snapshot.availableMemoryBytes) }} available`
                : gt`Agents keep waiting while the system frees up memory.`}
            </span>
          }
        />
        {storage !== null ? (
          <UsageRow
            label={gt({ context: "machine load row label" })`Disk`}
            fill={storage.primary.usedPercent}
            tone={toneOf(pressure?.disk)}
            muted
            value={`${formatBytes(storage.primary.usedBytes)} / ${formatBytes(storage.primary.totalBytes)}`}
            ariaValue={gt`${{ used: formatBytes(storage.primary.usedBytes) }} of ${{ total: formatBytes(storage.primary.totalBytes) }} used, ${{ free: formatBytes(storage.primary.freeBytes) }} free`}
            tooltip={
<<<<<<< HEAD
              <span className="text-foreground">
                {gt("Where RuCode keeps its data and worktrees")}
              </span>
||||||| 163c174803
              <span className="text-foreground">
                {gt("Where RuCode keeps its data and worktrees")}
              </span>
=======
              <DiskTooltip
                storage={storage}
                diskPressure={pressure?.disk}
                pressureFreeBytes={pressure?.diskFreeBytes}
              />
>>>>>>> 48308f146c
            }
          />
        ) : null}
        {liveReferee !== null ? <RefereeRow status={liveReferee} /> : null}
      </div>
      {liveReferee?.status === "present" ? <RefereeQueueNote status={liveReferee} /> : null}
    </ThreadDetailsSection>
  );
}

function RefereeRow({ status }: { readonly status: RefereeStatus }) {
  const gt = useGT();
  const modeLabel = useRefereeModeLabel();
  const label = gt("Referee", { $context: "machine load row label" });
  if (status.status === "unreadable") {
    return (
      <UsageRow
        label={label}
        fill={null}
        tone={null}
        value={gt("Unavailable")}
        tooltip={
          <span className="text-foreground">
            {gt("RuCode couldn't read the referee's status. It tries again every few seconds.")}
          </span>
        }
      />
    );
  }
  if (status.status === "absent") {
    const linuxOnly = gt("dispatch's referee runs only on Linux.");
    const copy = {
      mac: { value: gt("Not on this Mac"), tooltip: linuxOnly },
      "unsupported-platform": { value: gt("Not on this machine"), tooltip: linuxOnly },
      "not-running": {
        value: gt("Not running"),
        tooltip: gt("dp referee status found no referee running on this machine."),
      },
      "dp-missing": {
        value: gt("Not installed"),
        tooltip: gt("dp isn't installed on this machine."),
      },
    } satisfies Record<RefereeAbsent["reason"], object>;
    const { value, tooltip } = copy[status.reason];
    return (
      <UsageRow
        label={label}
        fill={null}
        tone={null}
        value={value}
        tooltip={<span className="text-foreground">{tooltip}</span>}
      />
    );
  }
  const overview = refereeOverview(status);
  const mode = modeLabel(status.mode);
  const count = status.runningCount;
  const value =
    status.queuedCount > 0
      ? gt("{mode} · {count} queued", { mode, count: status.queuedCount })
      : overview.runningLabelKind === "gates"
        ? gt("{mode} · {count, plural, one {{count} gate running} other {{count} gates running}}", {
            mode,
            count,
          })
        : overview.runningLabelKind === "jobs"
          ? gt("{mode} · {count, plural, one {{count} job running} other {{count} jobs running}}", {
              mode,
              count,
            })
          : mode;
  return (
    <UsageRow
      label={label}
      fill={null}
      tone={overview.tone === "warning" ? "warning" : null}
      value={value}
      tooltip={
        <>
          <span className="text-foreground">
            {gt("Memory for agents: {free} free of {budget}", {
              free: formatBytes(status.memory.freeBytes),
              budget: formatBytes(status.memory.budgetBytes),
            })}
          </span>
          {overview.head ? (
            <span lang="en" className="text-muted-foreground">
              {overview.head.reason}
            </span>
          ) : null}
        </>
      }
    />
  );
}

function RefereeQueueNote({ status }: { readonly status: RefereePresent }) {
  const gt = useGT();
  const { head, suggestModeAuto } = refereeOverview(status);
  if (head === null) return null;
  const gate = head.kind === "gate";
  const ahead = head.position - 1;
  const place =
    ahead === 0
      ? gate
        ? gt("A gate is queued, next in line.")
        : gt("A job is queued, next in line.")
      : gate
        ? gt("A gate is queued behind {count, plural, one {{count} job} other {{count} jobs}}.", {
            count: ahead,
          })
        : gt("A job is queued behind {count, plural, one {{count} job} other {{count} jobs}}.", {
            count: ahead,
          });
  const start =
    head.blocking === "mode"
      ? gt("It starts when the referee's mode allows new jobs.")
      : head.blocking === "memory"
        ? gt("It starts when agents have memory to spare.")
        : head.blocking === "gate-turn"
          ? gt("It starts when the gate ahead of it finishes.")
          : gt("It starts when the referee admits it.");
  return (
    <div className="mt-1 flex flex-col gap-1.5 px-2.5 text-xs">
      <div className="flex items-start gap-2 text-warning-foreground">
        <TriangleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
        <p className="min-w-0 flex-1">
          {place} {start}
        </p>
      </div>
      {suggestModeAuto ? (
        <>
          <p className="text-muted-foreground">{gt("Let the referee pick the mode again:")}</p>
          <CommandBlock command={REFEREE_MODE_AUTO_COMMAND} />
        </>
      ) : null}
    </div>
  );
}
