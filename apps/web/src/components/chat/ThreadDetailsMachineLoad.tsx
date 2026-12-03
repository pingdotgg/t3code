import { useAtomValue } from "@effect/atom-react";
import { refereeOverview } from "@t3tools/client-runtime/state/referee";
import {
  type EnvironmentId,
  type HostPressureLevel,
  REFEREE_MODE_AUTO_COMMAND,
  type RefereeAbsent,
  type RefereePresent,
  type RefereeStatus,
  worstHostPressureLevel,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { formatBytes } from "../../lib/formatBytes";
import { refereeStatusAtomFamily } from "../../rpc/referee";
import { useServerConfigs } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { CommandBlock } from "../CommandBlock";
import { useRefereeModeLabel } from "./refereeCopy";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { UsageRow, type UsageTone } from "./ThreadDetailsUsage";

const toneOf = (level: HostPressureLevel | undefined): UsageTone =>
  level === "severe" ? "error" : level === "elevated" ? "warning" : null;

const percent = (fraction: number) => Math.round(Math.max(0, Math.min(1, fraction)) * 100);

/** CPU, memory, disk and the dispatch referee on the machine the thread runs on. */
export function ThreadDetailsMachineLoad({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const result = useAtomValue(serverEnvironment.liveHostResources({ environmentId, input: {} }));
  const pressure = useServerConfigs().get(environmentId)?.hostPressure;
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
  const diskFree = snapshot.diskFreeBytes ?? null;
  const diskTotal = snapshot.diskTotalBytes ?? null;
  // CPU and storage stalls both slow work down, so the CPU row carries the worse of the two.
  const cpuTone =
    pressure === undefined
      ? null
      : toneOf(worstHostPressureLevel({ ...pressure, memory: "none", disk: "none" }));
  return (
    <ThreadDetailsSection
      headingId="thread-details-machine-load-heading"
      title={gt("Machine load")}
      showHeading={false}
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        <UsageRow
          label={gt("CPU", { $context: "machine load row label" })}
          fill={snapshot.cpuUtilization === null ? null : percent(snapshot.cpuUtilization)}
          tone={cpuTone}
          muted
          value={
            snapshot.cpuUtilization === null
              ? gt("Unavailable")
              : `${percent(snapshot.cpuUtilization)}%`
          }
          tooltip={
            <span className="text-foreground">
              {cpuTone === null
                ? gt("{count, plural, one {{count} CPU} other {{count} CPUs}}", {
                    count: snapshot.cpuCount,
                  })
                : gt("Work waits for a free CPU or for the disk, so agents run slowly.")}
            </span>
          }
        />
        <UsageRow
          label={gt("Memory", { $context: "machine load row label" })}
          fill={
            snapshot.totalMemoryBytes > 0 ? percent(usedMemory / snapshot.totalMemoryBytes) : null
          }
          tone={toneOf(pressure?.memory)}
          muted
          value={`${formatBytes(usedMemory)} / ${formatBytes(snapshot.totalMemoryBytes)}`}
          tooltip={
            <span className="text-foreground">
              {pressure?.memory === undefined || pressure.memory === "none"
                ? gt("{available} available", {
                    available: formatBytes(snapshot.availableMemoryBytes),
                  })
                : gt("Agents keep waiting while the system frees up memory.")}
            </span>
          }
        />
        {diskFree !== null && diskTotal !== null && diskTotal > 0 ? (
          <UsageRow
            label={gt("Disk", { $context: "machine load row label" })}
            fill={percent((diskTotal - diskFree) / diskTotal)}
            tone={toneOf(pressure?.disk)}
            muted
            value={gt("{free} free", { free: formatBytes(diskFree) })}
            tooltip={
              <span className="text-foreground">
                {gt("Where RuCode keeps its data and worktrees")}
              </span>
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
