import {
  BearerConnectionTarget,
  RelayConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { launchHintFor } from "./nativeWebSocketLaunchHint";

const environmentId = EnvironmentId.make("environment-1");
const SOCKET_URL = "wss://host.example.test/ws?frameParts=1";

const bearer = (httpBaseUrl: string, socketUrl = SOCKET_URL): PreparedConnection => ({
  environmentId,
  label: "Host",
  httpBaseUrl,
  socketUrl,
  socketHeaders: { authorization: "Bearer secret" },
  httpAuthorization: { _tag: "Bearer", token: "secret" },
  target: new BearerConnectionTarget({
    environmentId,
    label: "Host",
    connectionId: "learned:environment-1:https://host.example.test@saved-1",
  }),
});

const directDpop = (httpBaseUrl: string, socketUrl = SOCKET_URL): PreparedConnection => ({
  environmentId,
  label: "Host",
  httpBaseUrl,
  socketUrl,
  socketHeaders: { authorization: "DPoP access", dpop: "proof" },
  httpAuthorization: {
    _tag: "Dpop",
    accessToken: "access",
    expiresAtEpochMs: 1,
    directConnection: { connectionId: "saved-2", httpBaseUrl },
  },
  target: new BearerConnectionTarget({
    environmentId,
    label: "Host",
    connectionId: "learned:environment-1:https://host.example.test@saved-2",
  }),
});

describe("launchHintFor", () => {
  it("names a T3 Connect token by environment and a direct DPoP token by connection, never by token value", () => {
    const relay: PreparedConnection = {
      ...bearer("https://relay.example.test"),
      socketHeaders: { authorization: "DPoP access", dpop: "proof" },
      httpAuthorization: { _tag: "Dpop", accessToken: "access", expiresAtEpochMs: 1 },
      target: new RelayConnectionTarget({ environmentId, label: "Host" }),
    };
    const relayHint = launchHintFor(relay, SOCKET_URL);
    expect(relayHint).toEqual({
      url: SOCKET_URL,
      protocols: [],
      environmentId,
      scheme: "DPoP",
      credential: { store: "remoteDpopTokens", key: environmentId },
    });
    expect(JSON.stringify(relayHint)).not.toContain("access");

    const directHint = launchHintFor(directDpop("https://host.example.test"), SOCKET_URL);
    expect(directHint).toMatchObject({
      scheme: "DPoP",
      credential: { store: "credentials", key: "saved-2" },
    });
    expect(JSON.stringify(directHint)).not.toContain("access");
  });

  const loopbackUrl = "ws://127.0.0.1:3773/ws?frameParts=1";
  const lanUrl = "ws://192.168.1.4:3773/ws?frameParts=1";
  const spoofedUrl = "ws://127.evil.com:3773/ws?frameParts=1";
  it.each([
    {
      name: "a reusable Bearer credential over TLS",
      prepared: bearer("https://host.example.test"),
      socketUrl: SOCKET_URL,
    },
    {
      name: "a reusable Bearer credential on loopback",
      prepared: bearer("http://127.0.0.1:3773", loopbackUrl),
      socketUrl: loopbackUrl,
    },
    {
      name: "a DPoP credential over plain LAN HTTP",
      prepared: directDpop("http://192.168.1.4:3773", lanUrl),
      socketUrl: lanUrl,
    },
    {
      name: "a TLS connection whose socket fell back to plain LAN",
      prepared: directDpop("https://host.example.test"),
      socketUrl: lanUrl,
    },
    {
      name: "a host that only looks like loopback",
      prepared: directDpop("http://127.evil.com:3773", spoofedUrl),
      socketUrl: spoofedUrl,
    },
    {
      name: "socket headers that do not carry the prepared credential",
      prepared: {
        ...directDpop("https://host.example.test"),
        socketHeaders: { authorization: "DPoP other", dpop: "proof" },
      },
      socketUrl: SOCKET_URL,
    },
  ])("gives no hint for $name", ({ prepared, socketUrl }) => {
    expect(launchHintFor(prepared, socketUrl)).toBeNull();
  });

  it("gives a hint for a DPoP credential on loopback", () => {
    expect(
      launchHintFor(directDpop("http://127.0.0.1:3773", loopbackUrl), loopbackUrl),
    ).not.toBeNull();
  });
});
