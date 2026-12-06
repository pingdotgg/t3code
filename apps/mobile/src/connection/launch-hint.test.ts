import {
  BearerConnectionTarget,
  RelayConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { setLaunchHintMock, forgetLaunchHintMock, forgetRelayLaunchHintMock } = vi.hoisted(() => ({
  setLaunchHintMock: vi.fn(),
  forgetLaunchHintMock: vi.fn(),
  forgetRelayLaunchHintMock: vi.fn(),
}));

vi.mock("../native/nativeWebSocket", () => ({
  setLaunchHint: setLaunchHintMock,
  forgetLaunchHint: forgetLaunchHintMock,
  forgetRelayLaunchHint: forgetRelayLaunchHintMock,
}));

import {
  forgetRelayLaunchHints,
  recordValidatedHeaderSocket,
  resetLaunchHintStateForTests,
} from "./launch-hint";

const ENV_ID = EnvironmentId.make("env-launch-1");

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
    resetLaunchHintStateForTests();
    setLaunchHintMock.mockReset();
    forgetLaunchHintMock.mockReset();
    forgetRelayLaunchHintMock.mockReset();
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
  });
});
