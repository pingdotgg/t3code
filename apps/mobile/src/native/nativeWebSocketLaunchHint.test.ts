import {
  BearerConnectionTarget,
  RelayConnectionTarget,
  type PreparedConnection,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  MAX_LAUNCH_HINT_BOOTSTRAP_FRAME_BYTES,
  MAX_LAUNCH_HINT_BOOTSTRAP_FRAMES,
  launchHintFor,
  launchHintJson,
  validateBootstrapFrames,
} from "./nativeWebSocketLaunchHint";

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

    // Never fooled by hostnames starting with "127." that are not IPv4 loopback.
    const spoofedUrl = "ws://127.evil.com:3773/ws?frameParts=1";
    expect(launchHintFor(bearer("http://127.evil.com:3773", spoofedUrl), spoofedUrl)).toBeNull();

    const loopbackIpv4 = "ws://127.0.0.1:3773/ws?frameParts=1";
    expect(
      launchHintFor(bearer("http://127.0.0.1:3773", loopbackIpv4), loopbackIpv4),
    ).not.toBeNull();

    const loopbackName = "ws://localhost:3773/ws?frameParts=1";
    expect(
      launchHintFor(bearer("http://localhost:3773", loopbackName), loopbackName),
    ).not.toBeNull();

    const loopbackIpv6 = "ws://[::1]:3773/ws?frameParts=1";
    expect(launchHintFor(bearer("http://[::1]:3773", loopbackIpv6), loopbackIpv6)).not.toBeNull();
  });

  it("gives no hint when the socket headers do not carry the prepared credential", () => {
    const prepared = {
      ...bearer("https://host.example.test"),
      socketHeaders: { authorization: "Bearer other" },
    };
    expect(launchHintFor(prepared, SOCKET_URL)).toBeNull();
  });

  it("includes validated bootstrapFrames for wss:// and loopback hints, never for plain non-loopback ws://", () => {
    const frames = [
      JSON.stringify({ _tag: "Request", id: "1", tag: "subscribeServerConfig", payload: {} }),
      JSON.stringify({ _tag: "Request", id: "2", tag: "subscribeShell", payload: {} }),
      JSON.stringify({
        _tag: "Request",
        id: "3",
        tag: "subscribeThread",
        payload: { threadId: "thread-1", afterSequence: 42 },
      }),
    ];

    const wssHint = launchHintFor(bearer("https://host.example.test"), SOCKET_URL, {
      bootstrapFrames: frames,
    });
    expect(wssHint?.bootstrapFrames).toEqual(frames);

    const loopbackUrl = "ws://127.0.0.1:3773/ws?frameParts=1";
    const loopbackHint = launchHintFor(bearer("http://127.0.0.1:3773", loopbackUrl), loopbackUrl, {
      bootstrapFrames: frames,
    });
    expect(loopbackHint?.bootstrapFrames).toEqual(frames);

    const lanUrl = "ws://192.168.1.4:3773/ws?frameParts=1";
    expect(
      launchHintJson(bearer("http://192.168.1.4:3773", lanUrl), lanUrl, {
        bootstrapFrames: frames,
      }),
    ).toBeNull();
  });

  it("filters malformed, array, non-Request, and incomplete bootstrapFrames and enforces the max 8 frame cap", () => {
    const oversized = JSON.stringify({
      _tag: "Request",
      id: "oversized",
      tag: "subscribeShell",
      payload: { data: "x".repeat(MAX_LAUNCH_HINT_BOOTSTRAP_FRAME_BYTES) },
    });
    const manyValid = Array.from({ length: MAX_LAUNCH_HINT_BOOTSTRAP_FRAMES + 4 }, (_, index) =>
      JSON.stringify({ _tag: "Request", id: `boot:${index}`, tag: "subscribeShell" }),
    );
    const invalidFrames = [
      "",
      "   ",
      "not-json",
      "123",
      '"primitive"',
      "null",
      "[]",
      JSON.stringify([{ _tag: "Request", id: "boot:arr", tag: "subscribeShell" }]),
      JSON.stringify({ _tag: "Ping", id: "boot:ping", tag: "subscribeShell" }),
      JSON.stringify({ id: "boot:notag", tag: "subscribeShell" }),
      JSON.stringify({ _tag: "Request", tag: "subscribeShell" }),
      JSON.stringify({ _tag: "Request", id: "", tag: "subscribeShell" }),
      JSON.stringify({ _tag: "Request", id: "   ", tag: "subscribeShell" }),
      JSON.stringify({ _tag: "Request", id: 123, tag: "subscribeShell" }),
      JSON.stringify({ _tag: "Request", id: "boot:missing-rpc-tag" }),
      JSON.stringify({ _tag: "Request", id: "boot:empty-rpc-tag", tag: "" }),
      JSON.stringify({ _tag: "Request", id: "boot:ws-rpc-tag", tag: "  \t " }),
      JSON.stringify({ _tag: "Request", id: "boot:num-rpc-tag", tag: 42 }),
      oversized,
    ];
    const mixed = [...invalidFrames, ...manyValid];

    const validated = validateBootstrapFrames(mixed);
    expect(validated).toHaveLength(MAX_LAUNCH_HINT_BOOTSTRAP_FRAMES);
    expect(validated).toEqual(manyValid.slice(0, MAX_LAUNCH_HINT_BOOTSTRAP_FRAMES));

    const hintWithOnlyInvalid = launchHintFor(bearer("https://host.example.test"), SOCKET_URL, {
      bootstrapFrames: invalidFrames,
    });
    expect(hintWithOnlyInvalid?.bootstrapFrames).toBeUndefined();
  });
});
