import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import type { StoredConnectionActivity } from "../platform/storageDocument.ts";
import { isSandboxCatalogEntry } from "../state/sandboxLogic.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface StaleSandboxConnectionsInput {
  readonly entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly activity: ReadonlyMap<EnvironmentId, StoredConnectionActivity>;
  /** Null keeps every connection the age rule would remove; a gone sandbox's still goes. */
  readonly retentionDays: number | null;
  readonly now: number;
  /** Connected now, platform-managed, or otherwise kept whatever happens. */
  readonly keep: ReadonlySet<EnvironmentId>;
  /** Trying to connect now: kept unless the sandbox is gone, since it may be waking. */
  readonly connecting?: ReadonlySet<EnvironmentId>;
  /** Saved sandboxes whose label does not say so. */
  readonly sandboxIds?: ReadonlySet<EnvironmentId>;
  /** Whether the sandbox behind a connection is known to be deleted. */
  readonly isGone?: (environmentId: EnvironmentId) => boolean;
  /** Whether this device holds threads from the environment, which a removal would lose. */
  readonly hasLocalThreads?: (environmentId: EnvironmentId) => boolean;
}

export interface StaleSandboxConnections {
  readonly remove: ReadonlyArray<EnvironmentId>;
  /** Deleted sandboxes kept for their threads, which must stop trying to connect. */
  readonly pause: ReadonlyArray<EnvironmentId>;
  /** Sandbox connections with no recorded activity, to stamp as first seen now. */
  readonly stamp: ReadonlyArray<EnvironmentId>;
}

/**
 * What to do with each saved sandbox connection. One whose sandbox is gone is removed, or paused
 * while it holds this device's threads. Any other is removed once unused for longer than the
 * retention: the later of when it was added and last connected. One saved before activity was
 * recorded ages from when it was first seen.
 */
export function selectStaleSandboxConnections(
  input: StaleSandboxConnectionsInput,
): StaleSandboxConnections {
  const remove: Array<EnvironmentId> = [];
  const pause: Array<EnvironmentId> = [];
  const stamp: Array<EnvironmentId> = [];
  const cutoff = input.retentionDays === null ? null : input.now - input.retentionDays * DAY_MS;
  for (const [environmentId, entry] of input.entries) {
    if (entry.target._tag === "PrimaryConnectionTarget" || entry.pinned === true) continue;
    if (input.keep.has(environmentId)) continue;
    if (!isSandboxCatalogEntry(entry) && input.sandboxIds?.has(environmentId) !== true) continue;
    const gone = input.isGone?.(environmentId) === true;
    if (!gone && input.connecting?.has(environmentId) === true) continue;
    const activity = input.activity.get(environmentId);
    if (activity === undefined) stamp.push(environmentId);
    const lastUsed =
      activity === undefined
        ? input.now
        : Math.max(activity.addedAt, activity.lastConnectedAt ?? 0);
    const expired = cutoff !== null && lastUsed < cutoff;
    if (gone && !expired && input.hasLocalThreads?.(environmentId) === true) {
      pause.push(environmentId);
    } else if (gone || expired) {
      remove.push(environmentId);
    }
  }
  return { remove, pause, stamp: stamp.filter((id) => !remove.includes(id)) };
}
