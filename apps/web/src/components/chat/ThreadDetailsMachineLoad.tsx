import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  type HostPressureLevel,
  type HostResourcesSnapshot,
  worstHostPressureLevel,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT, plural, part } from "gt-react";
import { CpuIcon, HardDriveIcon, MemoryStickIcon } from "lucide-react";
import { use, useState, useSyncExternalStore, type ReactNode } from "react";

import { formatBytes } from "../../lib/formatBytes";
import { cn } from "../../lib/utils";
import { useHostPressure } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { Meter } from "../ui/meter";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { HiddenThreadContext } from "./backgroundThread";
import { ThreadDetailsControl } from "./ThreadDetailsControl";
import {
  type HostStorageSummary,
  percentOf,
  summarizeHostStorage,
} from "./ThreadDetailsMachineLoad.logic";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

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

type LoadTone = "destructive" | "warning" | null;

const toneOf = (level: HostPressureLevel | undefined): LoadTone =>
  level === "severe" ? "destructive" : level === "elevated" ? "warning" : null;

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
    // oxlint-disable-next-line t3code/no-dot-separated-text -- Main's translated disk summary string.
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
              ? // oxlint-disable-next-line t3code/no-dot-separated-text -- Main's translated disk pressure warning.
                gt`Almost out of disk space · ${{ free: warningFree }} free`
              : gt`Almost out of disk space`}
          </span>
          <span className="text-muted-foreground">
            {gt`Agents fail once the disk is full. Free space or remove unused worktrees.`}
          </span>
        </>
      ) : diskPressure === "elevated" ? (
        <span className="text-warning-foreground">
          {warningFree !== null
            ? // oxlint-disable-next-line t3code/no-dot-separated-text -- Main's translated disk pressure warning.
              gt`Running low on disk space · ${{ free: warningFree }} free`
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
                  <span className="shrink-0 text-caption text-muted-foreground">T3</span>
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

/** CPU, memory and disk on the machine the thread runs on, colored by whether work there stalls. */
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
  const pressure = useHostPressure(environmentId);
  const connected = useAtomValue(
    environmentPresentations.presentationsAtom,
    (presentations) => presentations.get(environmentId)?.connection.phase === "connected",
  );
  // A reconnecting query keeps its last sample, also briefly after it reconnects. Live gauges
  // stay hidden until a sample newer than the one held when the connection dropped arrives.
  const sample = result._tag === "Success" ? result.value : null;
  const [staleSample, setStaleSample] = useState<typeof sample>(null);
  if (!connected && sample !== null && sample !== staleSample) setStaleSample(sample);
  if (!connected || sample === null || sample === staleSample) return null;
  const snapshot = sample;
  const usedMemory = snapshot.totalMemoryBytes - snapshot.availableMemoryBytes;
  const storage = summarizeHostStorage(snapshot);
  // CPU and storage stalls both slow work down, so the CPU row carries the worse of the two.
  const cpuTone =
    pressure === undefined
      ? null
      : toneOf(worstHostPressureLevel({ ...pressure, memory: "none", disk: "none" }));
  return (
    <ThreadDetailsSection title={gt`Machine load`} variant="usage">
      {/* One grid, so the meters share a column and every value ends on the same edge. */}
      <div className="grid grid-cols-[calc(1rem+--spacing(2.5))_max-content_minmax(3rem,1fr)_minmax(0,max-content)] gap-x-2.5">
        <LoadRow
          label={gt({ context: "machine load row label" })`CPU`}
          icon={<CpuIcon className="size-4 shrink-0" aria-hidden />}
          fill={snapshot.cpuUtilization === null ? null : percentOf(snapshot.cpuUtilization)}
          tone={cpuTone}
          value={
            snapshot.cpuUtilization === null
              ? gt`Unavailable`
              : `${percentOf(snapshot.cpuUtilization)}%`
          }
          tooltip={
            cpuTone === null
              ? gt`${plural(
                  { count: snapshot.cpuCount },
                  {
                    one: part`${{ count: snapshot.cpuCount }} CPU`,
                    other: part`${{ count: snapshot.cpuCount }} CPUs`,
                  },
                )}`
              : gt`Work waits for a free CPU or for the disk, so agents run slowly.`
          }
        />
        <LoadRow
          label={gt({ context: "machine load row label" })`Memory`}
          icon={<MemoryStickIcon className="size-4 shrink-0" aria-hidden />}
          fill={
            snapshot.totalMemoryBytes > 0 ? percentOf(usedMemory / snapshot.totalMemoryBytes) : null
          }
          tone={toneOf(pressure?.memory)}
          value={memoryForms(usedMemory, snapshot.totalMemoryBytes)}
          tooltip={
            pressure?.memory === undefined || pressure.memory === "none"
              ? gt`${{ available: formatBytes(snapshot.availableMemoryBytes) }} available`
              : gt`Agents keep waiting while the system frees up memory.`
          }
        />
        {storage !== null ? (
          <LoadRow
            label={gt({ context: "machine load row label" })`Disk`}
            icon={<HardDriveIcon className="size-4 shrink-0" aria-hidden />}
            fill={storage.primary.usedPercent}
            tone={toneOf(pressure?.disk)}
            value={[
              gt`${{ free: formatBytes(storage.primary.freeBytes) }} free`,
              `${storage.primary.usedPercent}%`,
            ]}
            ariaValue={gt`${{ used: formatBytes(storage.primary.usedBytes) }} of ${{ total: formatBytes(storage.primary.totalBytes) }} used, ${{ free: formatBytes(storage.primary.freeBytes) }} free`}
            tooltip={
              <DiskTooltip
                storage={storage}
                diskPressure={pressure?.disk}
                pressureFreeBytes={pressure?.diskFreeBytes}
              />
            }
          />
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}

/** "16.8 GB / 62.8 GB", then "16.8 / 62.8 GB" when both share a unit, then the percent used. */
function memoryForms(used: number, total: number): readonly string[] {
  const usedText = formatBytes(used);
  const totalText = formatBytes(total);
  const full = `${usedText} / ${totalText}`;
  if (total <= 0) return [full];
  const usedUnit = usedText.slice(usedText.lastIndexOf(" "));
  const shared = totalText.endsWith(usedUnit)
    ? [`${usedText.slice(0, -usedUnit.length)} / ${totalText}`]
    : [];
  return [full, ...shared, `${percentOf(used / total)}%`];
}

/**
 * Shows the first form that fits, without measuring: each shorter form sits in a box that adds
 * no width, so it shares the line only while the longer form fits beside it and shows once that
 * form wraps onto the clipped second line.
 */
function FittedValue({ forms }: { readonly forms: readonly string[] }): ReactNode {
  const [form, ...shorter] = forms;
  if (shorter.length === 0) return <span className="min-w-0 truncate">{form}</span>;
  return (
    <span className="flex h-lh min-w-0 flex-wrap justify-end overflow-hidden">
      <span className="-ms-[100%] flex w-full justify-end [contain:inline-size]">
        <FittedValue forms={shorter} />
      </span>
      <span className="whitespace-nowrap">{form}</span>
    </span>
  );
}

/** The Context row's anatomy: icon, label, meter, value; the tooltip explains the tint. */
function LoadRow(props: {
  readonly label: string;
  readonly icon: ReactNode;
  readonly fill: number | null;
  readonly tone: LoadTone;
  /** Longest first; the row shows the first that fits. */
  readonly value: string | readonly string[];
  readonly ariaValue?: string;
  readonly tooltip: ReactNode;
}) {
  const gt = useGT();
  const forms = typeof props.value === "string" ? [props.value] : props.value;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <ThreadDetailsControl
            part="row"
            className="col-span-full grid cursor-default grid-cols-subgrid"
            render={
              <span
                tabIndex={0}
                aria-label={gt`${{ label: props.label }}: ${{ value: props.ariaValue ?? forms[0] }}`}
              />
            }
          />
        }
      >
        {props.icon}
        <span className="min-w-0 truncate">{props.label}</span>
        {props.fill !== null ? (
          <Meter value={props.fill} max={100} tone={props.tone ?? "neutral"} aria-hidden />
        ) : null}
        <span
          aria-hidden
          className={cn(
            // The Context row keeps 6px between meter and value; a text-only row spans the meter column.
            "-ms-1 flex min-w-0 justify-end tabular-nums text-muted-foreground",
            props.fill === null && "col-span-2 ms-0",
            props.tone === "destructive" && "text-error-foreground",
            props.tone === "warning" && "text-warning-foreground",
          )}
        >
          <FittedValue forms={forms} />
        </span>
      </TooltipTrigger>
      <TooltipPopup side="left" sideOffset={12}>
        <span className="text-foreground">{props.tooltip}</span>
      </TooltipPopup>
    </Tooltip>
  );
}
