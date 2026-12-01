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

describe("launchHintFor", () => {
  it("names a saved bearer credential by its store key, not by its value", () => {
    const hint = launchHintFor(bearer("https://host.example.test"), SOCKET_URL);
    expect(hint).toEqual({
      url: SOCKET_URL,
      protocols: [],
      environmentId,
      scheme: "Bearer",
      credential: { store: "credentials", key: "saved-1" },
    });
    expect(JSON.stringify(hint)).not.toContain("secret");
  });

  it("names a T3 Connect token by environment and a direct DPoP token by connection", () => {
    const relay: PreparedConnection = {
      ...bearer("https://relay.example.test"),
      socketHeaders: { authorization: "DPoP access", dpop: "proof" },
      httpAuthorization: { _tag: "Dpop", accessToken: "access", expiresAtEpochMs: 1 },
      target: new RelayConnectionTarget({ environmentId, label: "Host" }),
    };
    expect(launchHintFor(relay, SOCKET_URL)?.credential).toEqual({
      store: "remoteDpopTokens",
      key: environmentId,
    });

    const direct: PreparedConnection = {
      ...relay,
      httpAuthorization: {
        _tag: "Dpop",
        accessToken: "access",
        expiresAtEpochMs: 1,
        directConnection: { connectionId: "saved-2", httpBaseUrl: "https://host.example.test" },
      },
    };
    expect(launchHintFor(direct, SOCKET_URL)).toMatchObject({
      scheme: "DPoP",
      credential: { store: "credentials", key: "saved-2" },
    });
  });

  it("gives no hint where a credential must wait for the descriptor", () => {
    const lanUrl = "ws://192.168.1.4:3773/ws?frameParts=1";
    expect(launchHintFor(bearer("http://192.168.1.4:3773", lanUrl), lanUrl)).toBeNull();
    expect(launchHintFor(bearer("https://host.example.test"), lanUrl)).toBeNull();

    const loopbackUrl = "ws://127.0.0.1:3773/ws?frameParts=1";
    expect(launchHintFor(bearer("http://127.0.0.1:3773", loopbackUrl), loopbackUrl)).not.toBeNull();
  });

  it("gives no hint when the socket headers do not carry the prepared credential", () => {
    const prepared = {
      ...bearer("https://host.example.test"),
      socketHeaders: { authorization: "Bearer other" },
    };
    expect(launchHintFor(prepared, SOCKET_URL)).toBeNull();
  });
});
