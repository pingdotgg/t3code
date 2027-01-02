import { HostPressureDismissals } from "@t3tools/client-runtime/host-pressure-dismissals";
import { EnvironmentId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  HostPressure,
  type HostPressureAgent,
  hostPressureCulprit,
  hostPressureRanking,
} from "@t3tools/contracts/resourceTelemetry";
import * as Schema from "effect/Schema";
import * as UiAtom from "effect/ui/UiAtom";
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
