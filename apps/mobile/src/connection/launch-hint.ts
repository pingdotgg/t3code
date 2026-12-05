import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";

import * as NativeWebSocket from "../native/nativeWebSocket";
import { launchHintJson } from "../native/nativeWebSocketLaunchHint";
import { readBootSnapshotSync, type BootSnapshot } from "../persistence/boot-snapshot";

const SPLIT_COLUMNS_MIN_DIMENSION = 600;
const CACHE_RESUME_MAX_AGE_MILLIS = 12 * 60 * 60 * 1000;

/**
 * Shared server-config subscription flags used both by `Connection.layerWithOptions` and the
 * native `T3EarlySocket` `boot:config` bootstrap frame so `BootstrapProtocolAdapter` adopts the
 * pre-sent stream with zero payload drift.
 */
export const MOBILE_RPC_SESSION_OPTIONS = {
  omitKeybindings: true,
  usageLimitSources: true,
  hostPressure: true,
  usageLimitsCommand: true,
  providerCatalogsOnDemand: true,
  providerCatalogDigests: true,
  providerStatusDeltas: true,
  modelCapabilityProfiles: true,
} as const;

interface ParsedOriginFields {
  readonly omitIdleSubagents: boolean;
  readonly omitOlderSettled: boolean;
  readonly snapshotAt: number;
  readonly knownProjectIdentities?: string | undefined;
}

function parseOriginFields(value: unknown): ParsedOriginFields | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (
    typeof record.serverVersion !== "string" ||
    (record.databaseMigration !== null &&
      !(
        typeof record.databaseMigration === "number" && Number.isInteger(record.databaseMigration)
      )) ||
    typeof record.omitIdleSubagents !== "boolean" ||
    typeof record.omitOlderSettled !== "boolean" ||
    typeof record.snapshotAt !== "number" ||
    !Number.isFinite(record.snapshotAt)
  ) {
    return undefined;
  }
  const knownProjectIdentities =
    typeof record.knownProjectIdentities === "string" ? record.knownProjectIdentities : undefined;
  return {
    omitIdleSubagents: record.omitIdleSubagents,
    omitOlderSettled: record.omitOlderSettled,
    snapshotAt: record.snapshotAt,
    ...(knownProjectIdentities !== undefined ? { knownProjectIdentities } : {}),
  };
}

function currentDeviceRestoresThreadOnLaunch(): boolean {
  const isVitest = typeof process !== "undefined" && Boolean(process.env?.VITEST);
  if (isVitest) return false;
  try {
    const rn = require("react-native") as {
      readonly Platform?: { readonly OS?: string };
      readonly Dimensions?: {
        readonly get: (dim: "window") => { readonly width: number; readonly height: number };
      };
    };
    if (rn.Platform?.OS !== "ios") return false;
    const window = rn.Dimensions?.get("window");
    return (
      window !== undefined &&
      window.width >= SPLIT_COLUMNS_MIN_DIMENSION &&
      window.height >= SPLIT_COLUMNS_MIN_DIMENSION
    );
  } catch {
    return false;
  }
}

export interface BuildBootstrapFramesOptions {
  readonly includeActiveThread?: boolean;
  readonly nowMs?: number;
}

/**
 * Encodes Effect `RpcSerialization.layerJson` Request frames matching the exact payloads
 * `RpcSession`, `EnvironmentShellState`, and `EnvironmentThreadState` will issue on cold launch.
 */
export function buildBootstrapFramesForEnvironment(
  environmentId: EnvironmentId,
  snapshot: BootSnapshot | null = readBootSnapshotSync(),
  options?: BuildBootstrapFramesOptions,
): ReadonlyArray<string> {
  const cursor = snapshot?.syncCursors?.[environmentId];
  const nowMs = options?.nowMs ?? Date.now();
  const frames: Array<string> = [];

  const configPayload: Record<string, unknown> = {
    ...MOBILE_RPC_SESSION_OPTIONS,
    workspaceSnapshotsOnDemand: true,
  };
  if (typeof cursor?.knownConfigDigest === "string" && cursor.knownConfigDigest.length > 0) {
    configPayload.knownConfigDigest = cursor.knownConfigDigest;
  }
  frames.push(
    JSON.stringify({
      _tag: "Request",
      id: "boot:config",
      tag: WS_METHODS.subscribeServerConfig,
      payload: configPayload,
      headers: [],
    }),
  );

  const origin = parseOriginFields(cursor?.origin);
  if (
    typeof cursor?.shellSequence === "number" &&
    Number.isInteger(cursor.shellSequence) &&
    origin !== undefined &&
    nowMs - origin.snapshotAt >= 0 &&
    nowMs - origin.snapshotAt < CACHE_RESUME_MAX_AGE_MILLIS
  ) {
    const knownProjectIdentities =
      typeof cursor.knownProjectIdentities === "string"
        ? cursor.knownProjectIdentities
        : origin.knownProjectIdentities;
    const shellPayload: Record<string, unknown> = {
      afterSequence: cursor.shellSequence,
      httpSnapshotFallback: true,
      ...(knownProjectIdentities !== undefined ? { knownProjectIdentities } : {}),
      ...(origin.omitIdleSubagents ? { omitIdleSubagents: true } : {}),
      ...(origin.omitOlderSettled ? { omitOlderSettled: true } : {}),
      requestCompletionMarker: true,
    };
    frames.push(
      JSON.stringify({
        _tag: "Request",
        id: "boot:shell",
        tag: ORCHESTRATION_V2_WS_METHODS.subscribeShell,
        payload: shellPayload,
        headers: [],
      }),
    );
  }

  const includeActiveThread = options?.includeActiveThread ?? currentDeviceRestoresThreadOnLaunch();
  if (includeActiveThread) {
    const selectedThread = snapshot?.preferences?.workspaceSelections?.threads;
    if (selectedThread?.environmentId === environmentId && selectedThread.threadId.length > 0) {
      const threadId = selectedThread.threadId;
      const threadSequence =
        cursor?.threadSequences?.[threadId] ??
        (cursor?.activeThreadId === threadId ? cursor.threadSequence : undefined);
      if (
        typeof threadSequence === "number" &&
        Number.isInteger(threadSequence) &&
        threadSequence > 0
      ) {
        frames.push(
          JSON.stringify({
            _tag: "Request",
            id: "boot:thread",
            tag: ORCHESTRATION_V2_WS_METHODS.subscribeThread,
            payload: {
              threadId,
              afterSequence: threadSequence,
              requestCompletionMarker: true,
              acceptBoundedSnapshot: true,
              acceptDeferredWork: true,
              acceptCompactTurnItems: true,
              acceptCompactIds: true,
              acceptDedupedBodies: true,
            },
            headers: [],
          }),
        );
      }
    }
  }

  return frames;
}

interface ValidatedHeaderSocket {
  readonly prepared: PreparedConnection;
  readonly socketUrl: string;
}

const validatedSockets = new Map<EnvironmentId, ValidatedHeaderSocket>();
let activeHintEnvironmentId: EnvironmentId | null = null;
let lastWrittenHintJson: string | null = null;

function writeHintForValidated(validated: ValidatedHeaderSocket): void {
  const bootstrapFrames = buildBootstrapFramesForEnvironment(validated.prepared.environmentId);
  const hint = launchHintJson(validated.prepared, validated.socketUrl, { bootstrapFrames });
  if (hint === null) {
    NativeWebSocket.forgetLaunchHint(validated.prepared.environmentId);
    if (activeHintEnvironmentId === validated.prepared.environmentId) {
      lastWrittenHintJson = null;
    }
    return;
  }
  if (hint === lastWrittenHintJson) return;
  lastWrittenHintJson = hint;
  NativeWebSocket.setLaunchHint(hint);
}

/**
 * Records a validated header-authorized socket and persists the native `T3EarlySocket` launch
 * hint (with pipelined bootstrap frames) when the endpoint is TLS or loopback.
 */
export function recordValidatedHeaderSocket(input: ValidatedHeaderSocket): void {
  const probeHint = launchHintJson(input.prepared, input.socketUrl);
  if (probeHint === null) {
    const existingTlsHint = validatedSockets.get(input.prepared.environmentId);
    if (existingTlsHint !== undefined) {
      // A temporary plain-HTTP fallback must not write an insecure hint or wipe a validated TLS hint.
      activeHintEnvironmentId = input.prepared.environmentId;
      writeHintForValidated(existingTlsHint);
      return;
    }
    NativeWebSocket.forgetLaunchHint(input.prepared.environmentId);
    if (activeHintEnvironmentId === input.prepared.environmentId) {
      activeHintEnvironmentId = null;
      lastWrittenHintJson = null;
    }
    return;
  }
  validatedSockets.set(input.prepared.environmentId, input);
  activeHintEnvironmentId = input.prepared.environmentId;
  writeHintForValidated(input);
}

/**
 * Re-encodes and updates the native launch hint after boot-snapshot sync cursors or workspace
 * selections advance for the active hint environment.
 */
export function refreshLaunchHintForEnvironment(environmentId: EnvironmentId): void {
  if (activeHintEnvironmentId !== environmentId) return;
  const validated = validatedSockets.get(environmentId);
  if (validated === undefined) return;
  writeHintForValidated(validated);
}

/** Refreshes the active native launch hint (e.g. synchronously on AppState background). */
export function refreshActiveLaunchHint(): void {
  if (activeHintEnvironmentId === null) return;
  const validated = validatedSockets.get(activeHintEnvironmentId);
  if (validated === undefined) return;
  writeHintForValidated(validated);
}

/** Clears cached state and forgets any persisted native launch hint for an environment. */
export function forgetEnvironmentLaunchHint(environmentId: EnvironmentId): void {
  validatedSockets.delete(environmentId);
  if (activeHintEnvironmentId === environmentId) {
    activeHintEnvironmentId = null;
    lastWrittenHintJson = null;
  }
  NativeWebSocket.forgetLaunchHint(environmentId);
}

/** Immediately invalidates any cached or persisted relay-backed early-socket launch hints on sign-out. */
export function forgetRelayLaunchHints(): void {
  for (const [environmentId, validated] of validatedSockets) {
    const auth = validated.prepared.httpAuthorization;
    if (auth?._tag === "Dpop" && auth.directConnection === undefined) {
      validatedSockets.delete(environmentId);
      if (activeHintEnvironmentId === environmentId) {
        activeHintEnvironmentId = null;
        lastWrittenHintJson = null;
      }
      NativeWebSocket.forgetLaunchHint(environmentId);
    }
  }
  NativeWebSocket.forgetRelayLaunchHint();
}

/** Resets module state between isolated unit tests. */
export function resetLaunchHintStateForTests(): void {
  validatedSockets.clear();
  activeHintEnvironmentId = null;
  lastWrittenHintJson = null;
}
