import {
  BotActiveRunNotice,
  BotDigest,
  BotFailoverRole,
  BotPendingRun,
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  type BotHaSummary,
  type BotSyncStatus,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type { ReconcileMode } from "./botDocuments.ts";

export const DEFAULT_FAILOVER_TIMEOUT_SECONDS = 120;
export const DEFAULT_HEARTBEAT_INTERVAL_SECONDS = 15;
export const DEFAULT_GIT_PUSH_INTERVAL_SECONDS = 300;
const MAX_DISPATCHED_KEYS = 200;

export const BotHaState = Schema.Struct({
  version: Schema.Literal(1),
  peerEnvironmentId: EnvironmentId,
  preferredPrimaryId: Schema.NullOr(EnvironmentId),
  role: Schema.NullOr(BotFailoverRole),
  primaryEnvironmentId: Schema.NullOr(EnvironmentId),
  epoch: NonNegativeInt,
  lastPeerContactAt: Schema.NullOr(IsoDateTime),
  lastSyncAt: Schema.NullOr(IsoDateTime),
  lastSyncError: Schema.NullOr(Schema.String),
  lastGitPushAt: Schema.NullOr(IsoDateTime),
  lastGitPushError: Schema.NullOr(Schema.String),
  gitAheadCount: Schema.NullOr(NonNegativeInt),
  takeoverAt: Schema.NullOr(IsoDateTime),
  diverged: Schema.Boolean,
  pendingRuns: Schema.Array(BotPendingRun),
  dispatchedFailoverRunKeys: Schema.Array(BotDigest),
  activeRunNotice: Schema.NullOr(BotActiveRunNotice),
});
export type BotHaState = typeof BotHaState.Type;

const decodeHaState = Schema.decodeUnknownEffect(Schema.fromJsonString(BotHaState));
const encodeHaState = Schema.encodeEffect(Schema.fromJsonString(BotHaState));

export function initialHaState(input: {
  readonly localId: EnvironmentId;
  readonly peerId: EnvironmentId;
  readonly preferredPrimaryId: EnvironmentId | null;
  readonly nowIso: string;
}): BotHaState {
  if (input.preferredPrimaryId === null) {
    return {
      version: 1,
      peerEnvironmentId: input.peerId,
      preferredPrimaryId: null,
      role: null,
      primaryEnvironmentId: null,
      epoch: 0,
      lastPeerContactAt: input.nowIso,
      lastSyncAt: null,
      lastSyncError: null,
      lastGitPushAt: null,
      lastGitPushError: null,
      gitAheadCount: null,
      takeoverAt: null,
      diverged: false,
      pendingRuns: [],
      dispatchedFailoverRunKeys: [],
      activeRunNotice: null,
    };
  }
  const isPrimary = input.preferredPrimaryId === input.localId;
  return {
    version: 1,
    peerEnvironmentId: input.peerId,
    preferredPrimaryId: input.preferredPrimaryId,
    role: isPrimary ? "primary" : "standby",
    primaryEnvironmentId: isPrimary ? input.localId : input.peerId,
    epoch: 1,
    lastPeerContactAt: input.nowIso,
    lastSyncAt: null,
    lastSyncError: null,
    lastGitPushAt: null,
    lastGitPushError: null,
    gitAheadCount: null,
    takeoverAt: null,
    diverged: false,
    pendingRuns: [],
    dispatchedFailoverRunKeys: [],
    activeRunNotice: null,
  };
}

export const loadHaState = Effect.fn("BotFailover.loadState")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(stateDir, "bot-ha-state.json");
  if (!(yield* fs.exists(filePath))) return null;
  const raw = yield* fs.readFileString(filePath);
  return yield* decodeHaState(raw).pipe(Effect.orElseSucceed(() => null));
});

export const saveHaState = Effect.fn("BotFailover.saveState")(function* (
  stateDir: string,
  state: BotHaState,
) {
  const path = yield* Path.Path;
  const filePath = path.join(stateDir, "bot-ha-state.json");
  const bounded: BotHaState =
    state.dispatchedFailoverRunKeys.length > MAX_DISPATCHED_KEYS
      ? {
          ...state,
          dispatchedFailoverRunKeys: state.dispatchedFailoverRunKeys.slice(-MAX_DISPATCHED_KEYS),
        }
      : state;
  const contents = yield* encodeHaState(bounded);
  yield* writeFileStringAtomically({ filePath, contents });
});

export const removeHaState = Effect.fn("BotFailover.removeState")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(stateDir, "bot-ha-state.json");
  if (yield* fs.exists(filePath)) {
    yield* fs.remove(filePath).pipe(Effect.ignore);
  }
});

export interface LeadershipDecision {
  readonly winner: "local" | "remote";
  readonly epoch: number;
  readonly primaryEnvironmentId: EnvironmentId;
  readonly diverged: boolean;
}

/**
 * Total-order leadership resolution between two paired nodes:
 * 1. Higher monotonic epoch always wins.
 * 2. On equal epoch, the preferred primary wins (or lexicographically smaller environmentId).
 * Sets `diverged: true` whenever both sides believed they were primary (split-brain recovery).
 */
export function decideLeadership(
  local: {
    readonly id: EnvironmentId;
    readonly epoch: number;
    readonly role: BotFailoverRole;
    readonly preferredPrimaryId: EnvironmentId;
  },
  remote: {
    readonly id: EnvironmentId;
    readonly epoch: number;
    readonly role: BotFailoverRole;
    readonly preferredPrimaryId: EnvironmentId;
  },
): LeadershipDecision {
  const diverged = local.role === "primary" && remote.role === "primary";
  if (remote.epoch > local.epoch) {
    const primaryEnvironmentId = remote.role === "primary" ? remote.id : local.id;
    return {
      winner: primaryEnvironmentId === local.id ? "local" : "remote",
      epoch: remote.epoch,
      primaryEnvironmentId,
      diverged,
    };
  }
  if (local.epoch > remote.epoch) {
    const primaryEnvironmentId = local.role === "primary" ? local.id : remote.id;
    return {
      winner: primaryEnvironmentId === local.id ? "local" : "remote",
      epoch: local.epoch,
      primaryEnvironmentId,
      diverged,
    };
  }
  // Equal epoch: if exactly one side already holds primary role, keep it; otherwise tie-break.
  if (local.role === "primary" && remote.role === "standby") {
    return { winner: "local", epoch: local.epoch, primaryEnvironmentId: local.id, diverged: false };
  }
  if (remote.role === "primary" && local.role === "standby") {
    return {
      winner: "remote",
      epoch: remote.epoch,
      primaryEnvironmentId: remote.id,
      diverged: false,
    };
  }
  const preferred = local.preferredPrimaryId;
  const localWins =
    preferred === local.id
      ? true
      : preferred === remote.id
        ? false
        : local.id.localeCompare(remote.id) <= 0;
  return {
    winner: localWins ? "local" : "remote",
    epoch: local.epoch,
    primaryEnvironmentId: localWins ? local.id : remote.id,
    diverged,
  };
}

/** Detects host sleep or process stall so standby never mistakes its own sleep for primary death. */
export function detectWakeJump(
  previousTickMs: number,
  nowMs: number,
  heartbeatIntervalMs: number,
): boolean {
  if (previousTickMs <= 0) return false;
  return nowMs - previousTickMs > Math.max(heartbeatIntervalMs * 3, 45_000);
}

/** Determines whether a standby node should promote itself to primary now. */
export function shouldAutoPromote(input: {
  readonly autoFailover: boolean;
  readonly role: BotFailoverRole | null;
  readonly nowMs: number;
  readonly lastPeerContactMs: number | null;
  readonly silenceFloorMs: number;
  readonly failoverTimeoutMs: number;
  readonly hasOutboundLink: boolean;
  readonly consecutiveProbeFailures: number;
  readonly wakeJump: boolean;
}): boolean {
  if (!input.autoFailover || input.role !== "standby" || input.wakeJump) return false;
  const baselineMs = Math.max(input.lastPeerContactMs ?? 0, input.silenceFloorMs);
  if (baselineMs <= 0) return false;
  if (input.nowMs - baselineMs < input.failoverTimeoutMs) return false;
  if (input.hasOutboundLink && input.consecutiveProbeFailures < 2) return false;
  return true;
}

/** Determines whether a promoted non-preferred primary should gracefully hand back to preferredPrimary. */
export function shouldAutoFailback(input: {
  readonly autoFailback: boolean;
  readonly localId: EnvironmentId;
  readonly preferredPrimaryId: EnvironmentId | null;
  readonly role: BotFailoverRole | null;
  readonly peerConnected: boolean;
  readonly cleanSyncStreak: number;
  readonly localBotIdleMs: number;
}): boolean {
  if (!input.autoFailback || input.preferredPrimaryId === null) return false;
  if (input.role !== "primary" || input.localId === input.preferredPrimaryId) return false;
  if (!input.peerConnected || input.cleanSyncStreak < 2) return false;
  return input.localBotIdleMs >= 60_000;
}

/** Primary overwrites passive standby cleanly; legacy or split-brain recovery uses three-way merge. */
export function reconcileModeForHa(role: BotFailoverRole | null, diverged: boolean): ReconcileMode {
  if (diverged || role === null) return "three-way";
  return role === "primary" ? "prefer-local" : "prefer-remote";
}

export function toHaSummary(
  state: BotHaState,
  botBusy: boolean,
  accepted?: boolean,
): BotHaSummary | undefined {
  if (
    state.role === null ||
    state.primaryEnvironmentId === null ||
    state.preferredPrimaryId === null
  ) {
    return undefined;
  }
  return {
    epoch: state.epoch,
    role: state.role,
    primaryEnvironmentId: state.primaryEnvironmentId,
    preferredPrimaryId: state.preferredPrimaryId,
    botBusy,
    ...(accepted === undefined ? {} : { accepted }),
  };
}

export function buildBotSyncStatus(input: {
  readonly environmentId: EnvironmentId;
  readonly enabled: boolean;
  readonly peerLabel: string | null;
  readonly state: BotHaState | null;
  readonly autoFailover: boolean;
  readonly autoFailback: boolean;
  readonly failoverTimeoutSeconds: number;
  readonly heartbeatIntervalSeconds: number;
  readonly gitAutoPush: boolean;
  readonly fencing: boolean;
  readonly scheduledTaskCount: number;
  readonly nowMs: number;
  readonly nowIso: string;
}): BotSyncStatus {
  const { state } = input;
  if (!input.enabled || state === null) {
    return {
      enabled: false,
      environmentId: input.environmentId,
      peerEnvironmentId: null,
      peerLabel: null,
      role: null,
      primaryEnvironmentId: null,
      preferredPrimaryId: null,
      epoch: 0,
      autoFailover: input.autoFailover,
      autoFailback: input.autoFailback,
      failoverTimeoutSeconds: input.failoverTimeoutSeconds,
      heartbeatIntervalSeconds: input.heartbeatIntervalSeconds,
      gitAutoPush: input.gitAutoPush,
      peerConnection: "unknown",
      lastHeartbeatAt: null,
      lastSyncAt: null,
      lastSyncError: null,
      lastGitPushAt: null,
      lastGitPushError: null,
      gitAheadCount: null,
      takeoverAt: null,
      fencing: false,
      diverged: false,
      pendingRunCount: 0,
      scheduledTaskCount: input.scheduledTaskCount,
      stale: false,
      serverTime: input.nowIso,
    };
  }

  const heartbeatFreshMs = Math.max(input.heartbeatIntervalSeconds * 3_000, 60_000);
  const lastContactMs = state.lastPeerContactAt ? Date.parse(state.lastPeerContactAt) : NaN;
  const peerConnection =
    Number.isFinite(lastContactMs) && input.nowMs - lastContactMs <= heartbeatFreshMs
      ? "connected"
      : state.lastPeerContactAt === null
        ? "unknown"
        : "unreachable";

  const staleThresholdMs = Math.max(input.failoverTimeoutSeconds * 1_000, 120_000);
  const lastSyncMs = state.lastSyncAt ? Date.parse(state.lastSyncAt) : NaN;
  const stale = !Number.isFinite(lastSyncMs) || input.nowMs - lastSyncMs > staleThresholdMs;

  return {
    enabled: true,
    environmentId: input.environmentId,
    peerEnvironmentId: state.peerEnvironmentId,
    peerLabel: input.peerLabel,
    role: state.role,
    primaryEnvironmentId: state.primaryEnvironmentId,
    preferredPrimaryId: state.preferredPrimaryId,
    epoch: state.epoch,
    autoFailover: input.autoFailover,
    autoFailback: input.autoFailback,
    failoverTimeoutSeconds: input.failoverTimeoutSeconds,
    heartbeatIntervalSeconds: input.heartbeatIntervalSeconds,
    gitAutoPush: input.gitAutoPush,
    peerConnection,
    lastHeartbeatAt: state.lastPeerContactAt,
    lastSyncAt: state.lastSyncAt,
    lastSyncError: state.lastSyncError,
    lastGitPushAt: state.lastGitPushAt,
    lastGitPushError: state.lastGitPushError,
    gitAheadCount: state.gitAheadCount,
    takeoverAt: state.takeoverAt,
    fencing: input.fencing,
    diverged: state.diverged,
    pendingRunCount: state.pendingRuns.length,
    scheduledTaskCount: input.scheduledTaskCount,
    stale,
    serverTime: input.nowIso,
  };
}
