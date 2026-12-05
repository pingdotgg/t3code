import {
  BearerConnectionTarget,
  RelayConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { setLaunchHintMock, forgetLaunchHintMock, forgetRelayLaunchHintMock } = vi.hoisted(() => ({
  setLaunchHintMock: vi.fn(),
  forgetLaunchHintMock: vi.fn(),
  forgetRelayLaunchHintMock: vi.fn(),
}));

let mockBootSnapshot: Record<string, unknown> | null = null;

vi.mock("../native/nativeWebSocket", () => ({
  setLaunchHint: setLaunchHintMock,
  forgetLaunchHint: forgetLaunchHintMock,
  forgetRelayLaunchHint: forgetRelayLaunchHintMock,
}));

vi.mock("../persistence/boot-snapshot", () => ({
  readBootSnapshotSync: () => mockBootSnapshot,
}));

import { validateBootstrapFrames } from "../native/nativeWebSocketLaunchHint";
import {
  buildBootstrapFramesForEnvironment,
  forgetEnvironmentLaunchHint,
  forgetRelayLaunchHints,
  MOBILE_RPC_SESSION_OPTIONS,
  recordValidatedHeaderSocket,
  refreshActiveLaunchHint,
  refreshLaunchHintForEnvironment,
  resetLaunchHintStateForTests,
} from "./launch-hint";

const ENV_ID = EnvironmentId.make("env-launch-1");
const NOW_MS = 1_750_000_000_000;

function makePrepared(
  httpBaseUrl: string,
  socketUrl: string,
  environmentId = ENV_ID,
): PreparedConnection {
  const target = new BearerConnectionTarget({
    connectionId: "conn-1",
    environmentId,
    label: "Dev Host",
  });
  return {
    environmentId,
    label: "Dev Host",
    httpBaseUrl,
    socketUrl,
    httpAuthorization: {
      _tag: "Dpop",
      accessToken: "dpop-access-token",
      expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
      directConnection: { connectionId: "conn-1", httpBaseUrl },
    },
    socketHeaders: { authorization: "DPoP dpop-access-token", dpop: "proof" },
    target,
  };
}

describe("launch-hint", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW_MS);
    resetLaunchHintStateForTests();
    mockBootSnapshot = null;
    setLaunchHintMock.mockReset();
    forgetLaunchHintMock.mockReset();
    forgetRelayLaunchHintMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("builds valid boot:config, boot:shell, and boot:thread frames matching client payloads", () => {
    const snapshot = {
      preferences: {
        workspaceSelections: {
          threads: { environmentId: ENV_ID, threadId: "thread-42" },
        },
      },
      syncCursors: {
        [ENV_ID]: {
          knownConfigDigest: "sha256:abc123",
          shellSequence: 120,
          knownProjectIdentities: "proj-hash-1",
          origin: {
            serverVersion: "1.0.0",
            databaseMigration: 42,
            omitIdleSubagents: true,
            omitOlderSettled: true,
            snapshotAt: NOW_MS - 60_000,
          },
          activeThreadId: "thread-42",
          threadSequence: 900,
          threadSequences: { "thread-42": 905 },
        },
      },
    };

    const frames = buildBootstrapFramesForEnvironment(ENV_ID, snapshot, {
      includeActiveThread: true,
      nowMs: NOW_MS,
    });
    expect(validateBootstrapFrames(frames)).toEqual(frames);
    expect(frames).toHaveLength(3);

    expect(JSON.parse(frames[0]!)).toEqual({
      _tag: "Request",
      id: "boot:config",
      tag: WS_METHODS.subscribeServerConfig,
      payload: {
        ...MOBILE_RPC_SESSION_OPTIONS,
        workspaceSnapshotsOnDemand: true,
        knownConfigDigest: "sha256:abc123",
      },
      headers: [],
    });

    expect(JSON.parse(frames[1]!)).toEqual({
      _tag: "Request",
      id: "boot:shell",
      tag: ORCHESTRATION_V2_WS_METHODS.subscribeShell,
      payload: {
        afterSequence: 120,
        httpSnapshotFallback: true,
        knownProjectIdentities: "proj-hash-1",
        omitIdleSubagents: true,
        omitOlderSettled: true,
        requestCompletionMarker: true,
      },
      headers: [],
    });

    expect(JSON.parse(frames[2]!)).toEqual({
      _tag: "Request",
      id: "boot:thread",
      tag: ORCHESTRATION_V2_WS_METHODS.subscribeThread,
      payload: {
        threadId: "thread-42",
        afterSequence: 905,
        requestCompletionMarker: true,
        acceptBoundedSnapshot: true,
        acceptDeferredWork: true,
        acceptCompactTurnItems: true,
        acceptCompactIds: true,
        acceptDedupedBodies: true,
      },
      headers: [],
    });
  });

  it("omits boot:thread on compact phone launches and omits stale shell origins", () => {
    const snapshot = {
      preferences: {
        workspaceSelections: {
          threads: { environmentId: ENV_ID, threadId: "thread-42" },
        },
      },
      syncCursors: {
        [ENV_ID]: {
          shellSequence: 120,
          origin: {
            serverVersion: "1.0.0",
            databaseMigration: 42,
            omitIdleSubagents: true,
            omitOlderSettled: false,
            snapshotAt: NOW_MS - 13 * 60 * 60 * 1000,
          },
          threadSequences: { "thread-42": 905 },
        },
      },
    };

    const frames = buildBootstrapFramesForEnvironment(ENV_ID, snapshot, {
      includeActiveThread: false,
      nowMs: NOW_MS,
    });
    expect(frames).toHaveLength(1);
    expect(JSON.parse(frames[0]!).id).toBe("boot:config");
  });

  it("refreshes the persisted hint when sync cursors advance and forgets plain non-loopback HTTP", () => {
    const httpsPrepared = makePrepared(
      "https://host.example.test",
      "wss://host.example.test/ws?t3_frame_parts=1",
    );
    recordValidatedHeaderSocket({
      prepared: httpsPrepared,
      socketUrl: "wss://host.example.test/ws?t3_frame_parts=1",
    });
    expect(setLaunchHintMock).toHaveBeenCalledTimes(1);
    const firstHint = JSON.parse(setLaunchHintMock.mock.calls[0]![0] as string);
    expect(firstHint.bootstrapFrames).toHaveLength(1);

    // Unchanged refresh is a no-op.
    refreshLaunchHintForEnvironment(ENV_ID);
    expect(setLaunchHintMock).toHaveBeenCalledTimes(1);

    // Advancing boot snapshot cursors triggers an immediate updated hint write.
    mockBootSnapshot = {
      syncCursors: {
        [ENV_ID]: {
          knownConfigDigest: "sha256:fresh",
          shellSequence: 55,
          origin: {
            serverVersion: "1.0.0",
            databaseMigration: 10,
            omitIdleSubagents: true,
            omitOlderSettled: false,
            snapshotAt: NOW_MS - 1_000,
          },
        },
      },
    };
    refreshActiveLaunchHint();
    expect(setLaunchHintMock).toHaveBeenCalledTimes(2);
    const secondHint = JSON.parse(setLaunchHintMock.mock.calls[1]![0] as string);
    expect(secondHint.bootstrapFrames).toHaveLength(2);

    // A temporary plain-HTTP fallback never writes an insecure hint and preserves a validated TLS hint.
    const lanPrepared = makePrepared(
      "http://192.168.1.40:3773",
      "ws://192.168.1.40:3773/ws?t3_frame_parts=1",
    );
    recordValidatedHeaderSocket({
      prepared: lanPrepared,
      socketUrl: "ws://192.168.1.40:3773/ws?t3_frame_parts=1",
    });
    expect(setLaunchHintMock).toHaveBeenCalledTimes(2);
    expect(forgetLaunchHintMock).not.toHaveBeenCalled();

    // Without a previously validated TLS hint, plain non-loopback HTTP still clears any stored hint.
    resetLaunchHintStateForTests();
    recordValidatedHeaderSocket({
      prepared: lanPrepared,
      socketUrl: "ws://192.168.1.40:3773/ws?t3_frame_parts=1",
    });
    expect(setLaunchHintMock).toHaveBeenCalledTimes(2);
    expect(forgetLaunchHintMock).toHaveBeenCalledWith(ENV_ID);

    forgetEnvironmentLaunchHint(ENV_ID);
    expect(forgetLaunchHintMock).toHaveBeenCalledTimes(2);
  });

  it("keeps refreshing an environment whose TLS hint an HTTP fallback rewrote over another's", () => {
    const otherEnvId = EnvironmentId.make("env-launch-2");
    const socketUrl = "wss://host.example.test/ws?t3_frame_parts=1";
    const otherSocketUrl = "wss://other.example.test/ws?t3_frame_parts=1";
    recordValidatedHeaderSocket({
      prepared: makePrepared("https://host.example.test", socketUrl),
      socketUrl,
    });
    recordValidatedHeaderSocket({
      prepared: makePrepared("https://other.example.test", otherSocketUrl, otherEnvId),
      socketUrl: otherSocketUrl,
    });

    const lanSocketUrl = "ws://192.168.1.40:3773/ws?t3_frame_parts=1";
    recordValidatedHeaderSocket({
      prepared: makePrepared("http://192.168.1.40:3773", lanSocketUrl),
      socketUrl: lanSocketUrl,
    });
    expect(setLaunchHintMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(setLaunchHintMock.mock.calls[2]![0] as string).environmentId).toBe(ENV_ID);

    mockBootSnapshot = {
      syncCursors: { [ENV_ID]: { knownConfigDigest: "sha256:fresh" } },
    };
    refreshLaunchHintForEnvironment(ENV_ID);
    refreshActiveLaunchHint();
    expect(setLaunchHintMock).toHaveBeenCalledTimes(4);
    const refreshed = JSON.parse(setLaunchHintMock.mock.calls[3]![0] as string);
    expect(refreshed.environmentId).toBe(ENV_ID);
    expect(JSON.parse(refreshed.bootstrapFrames[0]).payload.knownConfigDigest).toBe("sha256:fresh");
  });

  it("forgets relay launch hints synchronously on sign-out while preserving direct DPoP hints", () => {
    const relayEnvId = EnvironmentId.make("env-relay-1");
    const relayPrepared: PreparedConnection = {
      environmentId: relayEnvId,
      label: "Relay Host",
      httpBaseUrl: "https://relay.example.test",
      socketUrl: "wss://relay.example.test/ws?t3_frame_parts=1",
      httpAuthorization: {
        _tag: "Dpop",
        accessToken: "relay-token",
        expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
      },
      socketHeaders: { authorization: "DPoP relay-token", dpop: "proof" },
      target: new RelayConnectionTarget({ environmentId: relayEnvId, label: "Relay Host" }),
    };

    recordValidatedHeaderSocket({
      prepared: makePrepared(
        "https://direct.example.test",
        "wss://direct.example.test/ws?t3_frame_parts=1",
      ),
      socketUrl: "wss://direct.example.test/ws?t3_frame_parts=1",
    });
    recordValidatedHeaderSocket({
      prepared: relayPrepared,
      socketUrl: relayPrepared.socketUrl,
    });
    expect(setLaunchHintMock).toHaveBeenCalledTimes(2);

    forgetRelayLaunchHints();
    expect(forgetLaunchHintMock).toHaveBeenCalledWith(relayEnvId);
    expect(forgetLaunchHintMock).not.toHaveBeenCalledWith(ENV_ID);
    expect(forgetRelayLaunchHintMock).toHaveBeenCalledTimes(1);

    // Refreshing the forgotten relay env does not re-write a stale hint.
    refreshLaunchHintForEnvironment(relayEnvId);
    expect(setLaunchHintMock).toHaveBeenCalledTimes(2);
  });
});
