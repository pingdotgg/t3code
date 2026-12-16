import { expect, it } from "@effect/vitest";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Socket from "effect/socket/Socket";
import { layerSigner, type DpopProofKey } from "./dpopProof.ts";
import { ManagedRelayDpopSigner } from "./managedRelay.ts";
import { openNoiseRpc, readNoisePin, verifyNoiseApproval } from "./noiseApproval.ts";

const unusedDpopSignerLayer = layerSigner({
  keyStore: "indexed-db",
  loadOrCreateKey: Effect.die("Unexpected device key access"),
}).pipe(Layer.provide(Digest.layerWebCrypto), Layer.provide(SecureRandom.layerWebCrypto));

const testProofKey: DpopProofKey = {
  publicJwk: {
    kty: "EC",
    crv: "P-256",
    x: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    y: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  },
  sign: () => Effect.succeed(new Uint8Array(64)),
};

const deviceProofSignerLayer = Layer.effect(
  ManagedRelayDpopSigner,
  Effect.map(ManagedRelayDpopSigner, (real) =>
    ManagedRelayDpopSigner.of({
      ...real,
      thumbprint: Effect.die("Unexpected pending code"),
      createProof: () => Effect.succeed("device-proof"),
    }),
  ),
).pipe(
  Layer.provide(
    layerSigner({
      keyStore: "indexed-db",
      loadOrCreateKey: Effect.succeed(testProofKey),
    }),
  ),
  Layer.provide(Digest.layerWebCrypto),
  Layer.provide(SecureRandom.layerWebCrypto),
);

const key = new Uint8Array(32).fill(3);
const pinText = Base64Url.encode(key);
const link = `t3noise://pair#env=env-1&pin=${pinText}`;

it("reads a pinned environment from the fragment and rejects ambiguous or malformed links", () => {
  expect(readNoisePin(link)).toEqual({ environmentId: "env-1", key });
  for (const invalid of [
    link.replace("#", "?"),
    link.replace("pair#", "pair/path#"),
    link + "&env=env-2",
    link + "&pin=" + pinText,
    link.replace("env-1", "%20"),
    link.replace(pinText, pinText.slice(1)),
    link.replace(pinText, pinText + "="),
    link.replace(pinText, pinText.slice(0, -1) + "!"),
  ]) {
    expect(readNoisePin(invalid), invalid).toBeNull();
  }
});

it.effect(
  "sends only the empty Noise hello when the relay cannot authenticate the pinned host",
  () =>
    Effect.gen(function* () {
      const opened: string[] = [];
      const writes: Array<string | Uint8Array> = [];
      const events = new EventTarget();
      const socket = Object.assign(events, {
        readyState: 1,
        send(data: string | Uint8Array) {
          writes.push(data);
          events.dispatchEvent(new MessageEvent("message", { data: new Uint8Array(80) }));
        },
        close() {},
      });
      const hello = new Uint8Array(48).fill(1);
      let released = false;
      const check = (wsBaseUrl: string) =>
        verifyNoiseApproval({
          pin: readNoisePin(link)!,
          wsBaseUrl,
          credential: "bootstrap-secret",
          createPeer: () => ({
            write(bytes) {
              expect(bytes).toHaveLength(0);
              return hello;
            },
            read() {
              throw new Error("Noise tag verification failed");
            },
            release() {
              released = true;
            },
          }),
        }).pipe(
          Effect.provideService(Socket.WebSocketConstructor, (url) => {
            opened.push(url);
            return socket;
          }),
          Effect.provide(unusedDpopSignerLayer),
          Effect.flip,
        );

      for (const address of ["invalid", "ws://relay.test/ws", "wss://user:pass@relay.test/ws"]) {
        expect(yield* check(address)).toMatchObject({ _tag: "NoiseApprovalError" });
      }
      expect(opened).toEqual([]);
      expect(yield* check("wss://relay.test/ws")).toMatchObject({ _tag: "NoiseApprovalError" });
      expect(opened).toEqual(["wss://relay.test/api/connect/e2ee/v1"]);
      expect(writes).toEqual([hello]);
      expect(released).toBe(true);
    }),
);

it.effect("allows plain ws only when the caller pinned the host key", () =>
  Effect.gen(function* () {
    const opened: string[] = [];
    let releases = 0;
    const signer = {
      thumbprint: Effect.die("Unexpected pending code"),
      createProof: () => Effect.succeed("device-proof"),
    };
    const socket = () => {
      const events = new EventTarget();
      let messages = 0;
      return Object.assign(events, {
        readyState: 1,
        send(data: Uint8Array | string) {
          if (typeof data === "string") throw new Error("Unexpected plaintext");
          messages += 1;
          const reply =
            messages === 1
              ? new Uint8Array(32)
              : new TextEncoder().encode(JSON.stringify({ status: "approved" }));
          events.dispatchEvent(new MessageEvent("message", { data: reply }));
        },
        close() {},
      });
    };
    const openSocket = (url: string) => {
      opened.push(url);
      return socket();
    };
    const input = (allowPinnedWs?: boolean) => ({
      pin: readNoisePin(link)!,
      credential: "one-time",
      wsBaseUrl: "ws://192.168.0.9:3773/ws",
      ...(allowPinnedWs === undefined ? {} : { allowPinnedWs }),
      createPeer: () => ({
        read: (bytes: Uint8Array) => bytes,
        write: (bytes: Uint8Array) => bytes,
        release() {
          releases += 1;
        },
      }),
    });
    const rpc = (allowPinnedWs?: boolean) =>
      openNoiseRpc(input(allowPinnedWs)).pipe(
        Effect.provideService(Socket.WebSocketConstructor, openSocket),
        Effect.provideService(ManagedRelayDpopSigner, signer),
        Effect.flip,
      );
    const approval = (allowPinnedWs?: boolean) =>
      verifyNoiseApproval(input(allowPinnedWs)).pipe(
        Effect.provideService(Socket.WebSocketConstructor, openSocket),
        Effect.provideService(ManagedRelayDpopSigner, signer),
        Effect.flip,
      );

    expect(yield* rpc(true)).toMatchObject({
      _tag: "NoiseApprovalError",
      message: "Host does not support encrypted RPC",
    });
    expect(opened).toEqual(["ws://192.168.0.9:3773/api/connect/e2ee/v1"]);
    expect(releases).toBe(1);
    expect(yield* rpc()).toMatchObject({ message: "Invalid secure relay endpoint" });
    expect(yield* rpc(false)).toMatchObject({ message: "Invalid secure relay endpoint" });
    expect(yield* approval(true)).toMatchObject({ message: "Invalid secure relay endpoint" });
    expect(opened).toHaveLength(1);
  }),
);

it.effect("refuses an approval-only host and closes the peer before returning the RPC error", () =>
  Effect.gen(function* () {
    const messages: Uint8Array[] = [];
    let released = false;
    const events = new EventTarget();
    const raw = Object.assign(events, {
      readyState: 1,
      send(data: Uint8Array | string) {
        if (typeof data === "string") throw new Error("Unexpected plaintext");
        messages.push(data);
        const reply =
          messages.length === 1
            ? new Uint8Array(32)
            : new TextEncoder().encode(JSON.stringify({ status: "approved" }));
        events.dispatchEvent(new MessageEvent("message", { data: reply }));
      },
      close() {},
    });
    const error = yield* openNoiseRpc({
      pin: readNoisePin(link)!,
      credential: "one-time",
      wsBaseUrl: "wss://relay.test/ws",
      createPeer: () => ({
        read: (bytes) => bytes,
        write: (bytes) => bytes,
        release() {
          released = true;
        },
      }),
    }).pipe(
      Effect.provideService(Socket.WebSocketConstructor, () => raw),
      Effect.provide(deviceProofSignerLayer),
      Effect.flip,
    );
    expect(error).toMatchObject({ _tag: "NoiseApprovalError" });
    expect(messages).toHaveLength(2);
    expect(JSON.parse(new TextDecoder().decode(messages[1]))).toMatchObject({
      mode: "rpc",
      orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
    });
    expect(released).toBe(true);
  }),
);

it.effect("hands the first queued RPC record and the live peer to the session scope", () =>
  Effect.gen(function* () {
    const events = new EventTarget();
    const emit = (data: Uint8Array) => events.dispatchEvent(new MessageEvent("message", { data }));
    const encoder = new TextEncoder();
    let released = false;
    const raw = Object.assign(events, {
      readyState: 1,
      send(data: Uint8Array | string) {
        if (typeof data === "string") throw new Error("Unexpected plaintext");
        if (data.length === 0) {
          emit(new Uint8Array(32));
          return;
        }
        emit(
          encoder.encode(
            JSON.stringify({
              status: "connected",
              orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
              auth: {
                policy: "remote-reachable",
                bootstrapMethods: [],
                sessionMethods: [],
                sessionCookieName: "test",
              },
              scopes: ["orchestration:read"],
              expiresAt: "2026-01-01T00:00:00.000Z",
            }),
          ),
        );
        emit(Uint8Array.of(0, 0, 0, 2, 123, 125));
      },
      close() {},
    });
    yield* Effect.gen(function* () {
      const reply = yield* openNoiseRpc({
        pin: readNoisePin(link)!,
        credential: "one-time",
        wsBaseUrl: "wss://relay.test/ws",
        createPeer: () => ({
          read: (bytes) => bytes,
          write: (bytes) => bytes,
          release() {
            released = true;
          },
        }),
      });
      if (reply.status !== "connected") throw new Error("Expected an RPC session");
      expect(yield* (yield* reply.socket.reader).pull).toEqual([encoder.encode("{}")]);
      expect(released).toBe(false);
    }).pipe(
      Effect.scoped,
      Effect.provideService(Socket.WebSocketConstructor, () => raw),
      Effect.provide(deviceProofSignerLayer),
    );
    expect(released).toBe(true);
  }),
);
