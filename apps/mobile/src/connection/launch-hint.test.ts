import {
  BearerConnectionTarget,
  RelayConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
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

import {
  buildBootstrapFramesForEnvironment,
  forgetRelayLaunchHints,
  recordValidatedHeaderSocket,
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

  it("builds boot frames that resume from the saved cursors, and only boot:config when they are stale", () => {
    const cursors = (snapshotAt: number) => ({
      preferences: {
        workspaceSelections: { threads: { environmentId: ENV_ID, threadId: "thread-42" } },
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
            snapshotAt,
          },
          activeThreadId: "thread-42",
          threadSequence: 900,
          threadSequences: { "thread-42": 905 },
        },
      },
    });

    const frames = buildBootstrapFramesForEnvironment(ENV_ID, cursors(NOW_MS - 60_000), {
      includeActiveThread: true,
      nowMs: NOW_MS,
    }).map((frame) => JSON.parse(frame));
    expect(frames.map((frame) => frame.id)).toEqual(["boot:config", "boot:shell", "boot:thread"]);
    expect(frames[0].payload.knownConfigDigest).toBe("sha256:abc123");
    expect(frames[1].payload).toMatchObject({
      afterSequence: 120,
      knownProjectIdentities: "proj-hash-1",
      omitIdleSubagents: true,
      omitOlderSettled: true,
    });
    // The per-thread cursor wins over the older single cursor.
    expect(frames[2].payload).toMatchObject({ threadId: "thread-42", afterSequence: 905 });

    // A shell cursor from an old snapshot is not resumed, and a phone launch opens no thread.
    const stale = buildBootstrapFramesForEnvironment(
      ENV_ID,
      cursors(NOW_MS - 13 * 60 * 60 * 1000),
      { includeActiveThread: false, nowMs: NOW_MS },
    );
    expect(stale.map((frame) => JSON.parse(frame).id)).toEqual(["boot:config"]);
  });

  it("writes a hint for a validated TLS socket and never for plain non-loopback HTTP", () => {
    const lanPrepared = makePrepared(
      "http://192.168.1.40:3773",
      "ws://192.168.1.40:3773/ws?t3_frame_parts=1",
    );
    // With no TLS hint saved, a plain HTTP socket clears whatever native still holds.
    recordValidatedHeaderSocket({ prepared: lanPrepared, socketUrl: lanPrepared.socketUrl });
    expect(setLaunchHintMock).not.toHaveBeenCalled();
    expect(forgetLaunchHintMock).toHaveBeenCalledWith(ENV_ID);
    forgetLaunchHintMock.mockClear();

    const tlsUrl = "wss://host.example.test/ws?t3_frame_parts=1";
    recordValidatedHeaderSocket({
      prepared: makePrepared("https://host.example.test", tlsUrl),
      socketUrl: tlsUrl,
    });
    expect(setLaunchHintMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(setLaunchHintMock.mock.calls[0]![0] as string).url).toBe(tlsUrl);

    // A temporary plain HTTP fallback keeps the validated TLS hint and writes nothing.
    recordValidatedHeaderSocket({ prepared: lanPrepared, socketUrl: lanPrepared.socketUrl });
    expect(setLaunchHintMock).toHaveBeenCalledTimes(1);
    expect(forgetLaunchHintMock).not.toHaveBeenCalled();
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
