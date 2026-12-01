import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentId, worstHostPressureLevel } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useState } from "react";

import { formatBytes } from "../../lib/formatBytes";
import { useServerConfigs } from "../../state/entities";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { ThreadDetailsSection } from "./ThreadDetailsSection";
import { UsageRow, usedTone } from "./ThreadDetailsUsage";

const percent = (fraction: number) => Math.round(Math.max(0, Math.min(1, fraction)) * 100);

/** CPU, memory and disk on the machine the thread runs on, colored by how full each is. */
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
  if (!connected || sample === null || sample === staleSample) return null;
  const snapshot = sample;
  const usedMemory = snapshot.totalMemoryBytes - snapshot.availableMemoryBytes;
  const diskFree = snapshot.diskFreeBytes ?? null;
  const diskTotal = snapshot.diskTotalBytes ?? null;
  const disk =
    diskFree !== null && diskTotal !== null && diskTotal > 0
      ? { free: diskFree, used: percent((diskTotal - diskFree) / diskTotal) }
      : null;
  const cpuUsed = snapshot.cpuUtilization === null ? null : percent(snapshot.cpuUtilization);
  const memoryUsed =
    snapshot.totalMemoryBytes > 0 ? percent(usedMemory / snapshot.totalMemoryBytes) : null;
  // CPU and storage stalls both slow work down, so the CPU row explains the worse of the two.
  const cpuStalled =
    pressure !== undefined &&
    worstHostPressureLevel({ ...pressure, memory: "none", disk: "none" }) !== "none";
  return (
    <ThreadDetailsSection
      headingId="thread-details-machine-load-heading"
      title={gt("Machine load")}
      showHeading={false}
    >
      <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] gap-x-3 text-xs">
        <UsageRow
          label={gt("CPU", { $context: "machine load row label" })}
          fill={cpuUsed}
          tone={usedTone(cpuUsed)}
          muted
          value={cpuUsed === null ? gt("Unavailable") : `${cpuUsed}%`}
          tooltip={
            <span className="text-foreground">
              {cpuStalled
                ? gt("Work waits for a free CPU or for the disk, so agents run slowly.")
                : gt("{count, plural, one {{count} CPU} other {{count} CPUs}}", {
                    count: snapshot.cpuCount,
                  })}
            </span>
          }
        />
        <UsageRow
          label={gt("Memory", { $context: "machine load row label" })}
          fill={memoryUsed}
          tone={usedTone(memoryUsed)}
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
        {disk !== null ? (
          <UsageRow
            label={gt("Disk", { $context: "machine load row label" })}
            fill={disk.used}
            tone={usedTone(disk.used)}
            muted
            value={gt("{free} free", { free: formatBytes(disk.free) })}
            tooltip={
              <span className="text-foreground">
                {gt("Where T3 Code keeps its data and worktrees")}
              </span>
            }
          />
        ) : null}
      </div>
    </ThreadDetailsSection>
  );
}
