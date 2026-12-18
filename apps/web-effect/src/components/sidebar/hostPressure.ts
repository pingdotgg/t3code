import {
  HostPressureDismissals,
  macOSMemoryMessage,
} from "@t3tools/client-runtime/host-pressure-dismissals";
import {
  EnvironmentId,
  HostPressure,
  type HostPressureAgent,
  type HostPressureKind,
  type ThreadId,
  hostPressureCulprit,
  hostPressureRanking,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { UiAtom } from "effect/ui";
import { msg, plural, part } from "gt-i18n";
import type { M } from "gt-i18n";

import { storedAtom } from "../../lib/storage.ts";
import { formatBytes } from "../settings/DataFormat.ts";

// apps/web's SidebarHostPressureWarning and SidebarThreadHostPressure wording, shared by the
// footer warning and the thread rows.

/** A connected environment's last host pressure, as the sidebar model carries it. */
export const HostPressureEntry = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  pressure: HostPressure,
  /** The server serves Force stop (`threadForceStop`); it still checks the session's scope. */
  canForceStop: Schema.Boolean,
  /** client-runtime hostReportsMoveBlockers: the host's `canMoveNow` can be trusted. */
  reportsMoveBlockers: Schema.Boolean,
});
export type HostPressureEntry = typeof HostPressureEntry.Type;

export const hostPressureOf = (
  entries: ReadonlyArray<HostPressureEntry>,
  environmentId: EnvironmentId,
): HostPressure | undefined =>
  entries.find((entry) => entry.environmentId === environmentId)?.pressure;

/** The warnings this device hid, under apps/web's key so both apps share them. */
export const StoredHostPressureDismissals = UiAtom.share(
  storedAtom("t3code:host-pressure-dismissals", HostPressureDismissals, () => []),
  { name: "StoredHostPressureDismissals", schema: HostPressureDismissals },
);

/** Memory or cores, whichever the server ranked agents by. */
export function hostPressureAgentUsage(
  m: M,
  agent: HostPressureAgent,
  rankedBy: "memory" | "cpu",
): string {
  return rankedBy === "memory" || agent.cpuCores === null
    ? formatBytes(agent.memoryBytes)
    : m(
        msg`${plural(
          { count: agent.cpuCores },
          {
            one: part`${{ count: agent.cpuCores }} core`,
            other: part`${{ count: agent.cpuCores }} cores`,
          },
        )}`,
      );
}

/**
 * The note a thread row shows when its agent is among the heaviest on a machine short on memory
 * or CPU; null otherwise. A disconnected machine's last sample is stale, so it says nothing.
 */
export function threadHostPressureNote(
  pressure: HostPressure | undefined,
  threadId: ThreadId,
  connected: boolean,
  m: M,
): string | null {
  const agent = hostPressureCulprit(pressure, threadId);
  if (agent === null || pressure === undefined || !connected) return null;
  const rankedBy = hostPressureRanking(pressure);
  const usage = hostPressureAgentUsage(m, agent, rankedBy);
  return rankedBy === "memory"
    ? m(msg`Using ${{ usage }} while this machine is low on memory. Stopping it helps the rest.`)
    : m(msg`Using ${{ usage }} while this machine is overloaded. Stopping it helps the rest.`);
}

/** Overload covers both CPU and storage stalls, which share one title. */
const titleGroup = (kind: HostPressureKind) => (kind === "io" ? "cpu" : kind);

export const startsTitleGroup = (kinds: ReadonlyArray<HostPressureKind>, index: number) =>
  index === 0 || titleGroup(kinds[index]!) !== titleGroup(kinds[index - 1]!);

export function machinesTitle(
  m: M,
  strained: ReadonlyArray<{ readonly kinds: ReadonlyArray<HostPressureKind> }>,
): string {
  const count = strained.length;
  const groups = new Set(strained.map((entry) => titleGroup(entry.kinds[0]!)));
  if (groups.size > 1) return m(msg`${{ count }} machines need attention`);
  switch ([...groups][0]!) {
    case "memory":
      return m(msg`${{ count }} machines are low on memory`);
    case "disk":
      return m(msg`${{ count }} machines are almost out of disk space`);
    default:
      return m(msg`${{ count }} machines are overloaded`);
  }
}

export function kindTitle(m: M, kind: HostPressureKind, name: string | null): string {
  switch (kind) {
    case "memory":
      return name === null ? m(msg`Low on memory`) : m(msg`${{ name }} is low on memory`);
    case "disk":
      return name === null
        ? m(msg`Almost out of disk space`)
        : m(msg`${{ name }} is almost out of disk space`);
    case "cpu":
    case "io":
      return name === null ? m(msg`Machine overloaded`) : m(msg`${{ name }} is overloaded`);
  }
}

/** Without a single machine's reading, the disk explanation leaves out the free space. */
export function kindExplanation(
  m: M,
  kind: HostPressureKind,
  pressure: HostPressure | null,
): string {
  switch (kind) {
    case "memory":
      // apps/web: macOS's own warning counts agents in T3 Code's total, so it says how much.
      if (pressure?.macOSMemory) return m(macOSMemoryMessage(pressure.macOSMemory, formatBytes));
      return m(
        msg`Agents keep waiting while the system frees up memory, so they may stop responding. Stopping the largest agent helps the rest.`,
      );
    case "disk":
      return pressure === null || pressure.diskFreeBytes === null
        ? m(msg`Agents fail once the disk is full. Remove worktrees you no longer need.`)
        : m(
            msg`${{ free: formatBytes(pressure.diskFreeBytes) }} left where T3 Code keeps its data and worktrees. Agents fail once it is full. Remove worktrees you no longer need.`,
          );
    case "cpu":
      return m(msg`Work waits for a free CPU most of the time, so agents and builds run slowly.`);
    case "io":
      return m(msg`Work waits on disk reads and writes most of the time, so agents run slowly.`);
  }
}
