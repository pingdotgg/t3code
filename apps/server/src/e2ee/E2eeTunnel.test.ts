import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import { expect, it } from "@effect/vitest";
import { E2EE_DEVICE_SEED_BYTES, spkiPin } from "@t3tools/shared/e2eeTunnel";
import {
  makeForwarder,
  makeForwarders,
  socketDuplex,
  type TunnelDeviceIdentity,
  tunnelDeviceIdentity,
  verifyTunnel,
} from "@t3tools/shared/e2eeTunnelNode";
import * as NodeNet from "node:net";
import * as Context from "effect/Context";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Socket from "effect/socket/Socket";

import { requestUrl } from "../requestUrl.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as E2eeTunnel from "./E2eeTunnel.ts";
import * as TlsIdentity from "./TlsIdentity.ts";
import { tunnelOrigin } from "./tunnelConnections.ts";

const makeIdentity = Signature.Signature.pipe(
  Effect.flatMap((signature) => signature.generateKeyPair(Signature.mlDsa65)),
  Effect.flatMap(({ privateKey }) => TlsIdentity.fromPrivateKey(privateKey)),
  Effect.provide(NodeCrypto.layer),
);
const otherPin = spkiPin(new Uint8Array(32));

/** A host whose only other route echoes request bodies and counts the requests it sees. */
const serveHost = Effect.fn(function* (
  options: { readonly encryptedOnly?: boolean; readonly guests?: boolean } = {},
) {
  const identity = yield* makeIdentity;
  const received: Array<string> = [];
  const echo = HttpRouter.add(
    "POST",
    "/echo",
    Effect.gen(function* () {
      const body = yield* (yield* HttpServerRequest.HttpServerRequest).text;
      const request = yield* HttpServerRequest.HttpServerRequest;
      received.push(body);
      return HttpServerResponse.text(
        `echo:${body} ${requestUrl(request).pipe(Option.getOrThrow).protocol}`,
      );
    }),
  );
  const origin = HttpRouter.add(
    "GET",
    "/origin",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      return yield* HttpServerResponse.json(
        tunnelOrigin(NodeHttpServerRequest.toIncomingMessage(request).socket) ?? null,
      );
    }),
  );
  const services = yield* Layer.build(
    HttpRouter.serve(
      Layer.mergeAll(E2eeTunnel.routeLayer, echo, origin).pipe(
        Layer.provide(E2eeTunnel.layerEncryptedConnectionsOnly),
      ),
      { disableListenLog: true },
    ).pipe(
      Layer.provideMerge(NodeHttpServer.layerTest),
      Layer.provideMerge(
        ServerSettings.layerTest({
          requireEncryptedConnections: options.encryptedOnly === true,
          guestSharingEnabled: options.guests === true,
        }),
      ),
      Layer.provide(Layer.succeed(TlsIdentity.TlsIdentity, identity)),
    ),
  );
  const address = HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address);
  return {
    httpBaseUrl: address,
    pin: identity.pin,
    received,
    settings: Context.get(services, ServerSettings.ServerSettingsService),
  };
});

/** A raw connection to the host after it answered `head`, for what no HTTP client would send. */
const connectRaw = Effect.fn(function* (httpBaseUrl: string, head: ReadonlyArray<string>) {
  const { hostname, port } = new URL(httpBaseUrl);
  const socket = yield* Effect.acquireRelease(
    Effect.sync(() => NodeNet.connect(Number(port), hostname).on("error", () => {})),
    (open) => Effect.sync(() => open.destroy()),
  );
  const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
  const answered = new Promise<Buffer>((resolve) => socket.once("data", resolve));
  socket.write([...head, `Host: ${hostname}`, "", ""].join("\r\n"));
  const answer = yield* Effect.promise(() => answered);
  const status = Number(answer.toString("latin1").split(" ")[1]);
  return { socket, status, closed: Effect.promise(() => closed) };
});

it.effect("carries requests through TLS that the host terminates", () =>
  Effect.gen(function* () {
    const host = yield* serveHost();
    const forwarder = yield* makeForwarder({
      httpBaseUrl: host.httpBaseUrl,
      pin: host.pin,
    });
    const reply = yield* HttpClient.post(new URL("/echo", forwarder.httpBaseUrl), {
      body: HttpBody.text("hello"),
    }).pipe(Effect.flatMap((response) => response.text));
    // The URL the client addressed, which DPoP proofs sign: the tunnel's TLS is not the request's.
    expect(reply).toBe("echo:hello http:");
    expect(host.received).toEqual(["hello"]);
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it.effect("sends nothing to a host whose key does not match the pin", () =>
  Effect.gen(function* () {
    const host = yield* serveHost();
    const forwarder = yield* makeForwarder({
      httpBaseUrl: host.httpBaseUrl,
      pin: otherPin,
    });
    const failed = yield* HttpClient.post(new URL("/echo", forwarder.httpBaseUrl), {
      body: HttpBody.text("secret"),
    }).pipe(Effect.flip);
    expect(failed._tag).toBe("HttpClientError");
    expect(host.received).toEqual([]);
    const verified = yield* verifyTunnel({
      httpBaseUrl: host.httpBaseUrl,
      pin: otherPin,
    }).pipe(Effect.flip);
    expect(verified._tag === "E2eeTunnelError" && verified.reason).toBe("pin-mismatch");
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it.effect("with encryption required, refuses what crossed a relay and admits the tunnel", () =>
  Effect.gen(function* () {
    const host = yield* serveHost({ encryptedOnly: true });
    const relayed = yield* HttpClient.post(new URL("/echo", host.httpBaseUrl), {
      body: HttpBody.text("relayed"),
      headers: { "cf-ray": "8f1a2b3c4d5e6f70-AMS" },
    });
    expect(relayed.status).toBe(403);
    // Another local proxy looks like this machine too, even when its client can't be read.
    for (const header of [
      { "x-forwarded-for": "203.0.113.9:51234" },
      { "x-forwarded-for": "unknown" },
      { forwarded: "for=203.0.113.9" },
      { "x-real-ip": "203.0.113.9" },
    ]) {
      const proxied = yield* HttpClient.get(new URL("/origin", host.httpBaseUrl), {
        headers: header,
      });
      expect(proxied.status).toBe(403);
    }
    const forwarder = yield* makeForwarder({
      httpBaseUrl: host.httpBaseUrl,
      pin: host.pin,
    });
    const tunnelled = yield* HttpClient.post(new URL("/echo", forwarder.httpBaseUrl), {
      body: HttpBody.text("tunnelled"),
      headers: { "cf-ray": "8f1a2b3c4d5e6f70-AMS" },
    });
    expect(tunnelled.status).toBe(200);
    expect(host.received).toEqual(["tunnelled"]);
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it.effect("turning on required encryption ends connections already in the clear", () =>
  Effect.gen(function* () {
    const host = yield* serveHost();
    const relayed = yield* connectRaw(host.httpBaseUrl, [
      "GET /origin HTTP/1.1",
      "cf-ray: 8f1a2b3c4d5e6f70-AMS",
    ]);
    yield* host.settings.updateSettings({ requireEncryptedConnections: true });
    yield* relayed.closed;
  }),
);

// Anyone who reaches the port can open the tunnel, and `ws` holds an unfinished message in memory.
it.effect("drops a tunnel that never finishes an oversized message", () =>
  Effect.gen(function* () {
    const host = yield* serveHost();
    const tunnel = yield* connectRaw(host.httpBaseUrl, [
      "GET /api/e2e/tunnel HTTP/1.1",
      "Connection: Upgrade",
      "Upgrade: websocket",
      "Sec-WebSocket-Version: 13",
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    ]);
    const header = Buffer.alloc(14);
    header[0] = 0x82;
    header[1] = 0xff;
    header.writeBigUInt64BE(90_000_000n, 2);
    tunnel.socket.write(header);
    tunnel.socket.write(Buffer.alloc(2 * 1024 * 1024));
    yield* tunnel.closed;
  }),
);

it.effect("with guest links on, lets only the guest page cross a relay unencrypted", () =>
  Effect.gen(function* () {
    const host = yield* serveHost({ encryptedOnly: true, guests: true });
    const relayed = (method: "GET" | "POST", path: string) =>
      HttpClient.execute(
        HttpClientRequest.make(method)(new URL(path, host.httpBaseUrl)).pipe(
          HttpClientRequest.setHeader("cf-ray", "8f1a2b3c4d5e6f70-AMS"),
        ),
      ).pipe(Effect.map((response) => response.status));
    // No such routes in this host: anything but 403 means the gate let it through.
    expect(yield* relayed("POST", "/api/guest/redeem")).toBe(404);
    expect(yield* relayed("GET", "/guest")).toBe(404);
    expect(yield* relayed("GET", "/assets/index-abc123.js")).toBe(404);
    expect(yield* relayed("POST", "/echo")).toBe(403);
    expect(yield* relayed("GET", "/api/assets/secret")).toBe(403);
    // Open paths match exactly, and dot segments never count as one of them.
    for (const path of ["/api/guest/../echo", "/api/hooks/%2e%2e/echo", "/assets/../echo"]) {
      // Raw, because a URL would resolve the dots before sending.
      const { status } = yield* connectRaw(host.httpBaseUrl, [
        `GET ${path} HTTP/1.1`,
        "cf-ray: 8f1a2b3c4d5e6f70-AMS",
      ]);
      expect(status, path).toBe(403);
    }
    expect(yield* relayed("GET", "/api/e2e/tunnelfoo")).toBe(403);
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it.effect("shares one forwarder per host and key, and opens another after a failure", () =>
  Effect.gen(function* () {
    const host = yield* serveHost();
    const target = { httpBaseUrl: host.httpBaseUrl, pin: host.pin };
    let attempts = 0;
    const forwarderFor = yield* makeForwarders(() =>
      Effect.suspend(() => (++attempts === 1 ? Effect.fail("unreachable") : Effect.void)),
    );
    expect(yield* Effect.flip(forwarderFor(target))).toBe("unreachable");
    const [first, second] = yield* Effect.all([forwarderFor(target), forwarderFor(target)], {
      concurrency: "unbounded",
    });
    expect(second.port).toBe(first.port);
    const other = yield* forwarderFor({ ...target, pin: otherPin });
    expect(other.port).not.toBe(first.port);
    expect(attempts).toBe(3);
  }),
);

// Clients drop the connection on a message past their limit, 16 MiB on iOS.
it.effect("splits a large write into messages every client accepts", () =>
  Effect.gen(function* () {
    const sent: Array<Uint8Array> = [];
    const duplex = yield* socketDuplex(
      Socket.make({
        reader: Effect.succeed({
          pull: Effect.never,
          upgrade: Socket.SocketUpgradeError.unsupported,
        }),
        writer: Effect.succeed({
          write: (chunk) =>
            Effect.sync(() => {
              if (chunk instanceof Uint8Array) sent.push(chunk);
            }),
          writeAll: () => Effect.void,
        }),
      }),
    );
    const body = Buffer.alloc(1_000_000, "abc");
    yield* Effect.callback<void>((resume) => {
      duplex.write(body, () => resume(Effect.void));
    });
    expect(Math.max(...sent.map((chunk) => chunk.byteLength))).toBeLessThanOrEqual(256 * 1024);
    expect(Buffer.concat(sent).equals(body)).toBe(true);
  }),
);

// Port guards, private-network-only hosts and session IPs read these; a bare TLS socket has none.
it.effect("gives tunnel connections the outer connection's port and client address", () =>
  Effect.gen(function* () {
    const host = yield* serveHost();
    const forwarder = yield* makeForwarder({
      httpBaseUrl: host.httpBaseUrl,
      pin: host.pin,
    });
    const origin = yield* HttpClient.get(new URL("/origin", forwarder.httpBaseUrl)).pipe(
      Effect.flatMap((response) => response.json),
    );
    expect(origin).toEqual({
      clientIpAddress: "127.0.0.1",
      localPort: Number(new URL(host.httpBaseUrl).port),
      direct: true,
      tailscalePeer: false,
    });
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it.effect("tells requests which device opened their tunnel, if it has a key", () =>
  Effect.gen(function* () {
    const host = yield* serveHost();
    const tunnelKeySeen = Effect.fnUntraced(function* (device?: TunnelDeviceIdentity) {
      const forwarder = yield* makeForwarder({ ...host, device });
      const response = yield* HttpClient.get(new URL("/origin", forwarder.httpBaseUrl));
      return ((yield* response.json) as { readonly tunnelKey?: string }).tunnelKey;
    });
    // The iOS and Android modules must make this same key from this seed.
    const seed = Uint8Array.from({ length: E2EE_DEVICE_SEED_BYTES }, (_, index) => index);
    expect(yield* tunnelKeySeen(tunnelDeviceIdentity(seed))).toBe(
      "uLYhMb--hEM--yJz1_W4f3oihUos_TZvwq6thtg3xS0",
    );
    expect(yield* tunnelKeySeen()).toBeUndefined();
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);
