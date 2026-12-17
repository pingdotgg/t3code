import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope, type AuthEnvironmentScope } from "@t2code/contracts/auth";
import { DeviceHostId, DeviceId, LOCAL_DEVICE_HOST_ID } from "@t2code/contracts/device";
import { DeviceHostId, DeviceId } from "@t2code/contracts";
import { expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DeviceHost from "./DeviceHost.ts";
import * as DeviceHubProxy from "./DeviceHubProxy.ts";
import * as DeviceService from "./DeviceService.ts";

const pngChunk = (type: string, length: number) => [
  (length >>> 24) & 0xff,
  (length >>> 16) & 0xff,
  (length >>> 8) & 0xff,
  length & 0xff,
  ...Array.from(type, (character) => character.charCodeAt(0)),
  ...new Array<number>(length + 4).fill(0),
];

const VALID_PNG = new Uint8Array([
  137,
  80,
  78,
  71,
  13,
  10,
  26,
  10,
  ...pngChunk("IHDR", 13),
  ...pngChunk("IEND", 0),
]);

const makeAuthLayer = (prefix: string) => {
  const layerSqlite = SqlitePersistence.layerMemory;
  const layerBase = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  return EnvironmentAuth.layer.pipe(
    Layer.provideMerge(layerSqlite),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix })),
    Layer.provide(layerBase),
  );
};

const makeTestDeviceHost = (input: {
  readonly id: DeviceHostId;
  readonly upstream?: DeviceHost.DeviceHostReady["upstream"];
  readonly screenshots: Array<{ readonly hostId: DeviceHostId; readonly deviceId: DeviceId }>;
}): DeviceHost.DeviceHost["Service"] => {
  const unexpected = Effect.die("Unexpected device operation");
  const ready: DeviceHost.DeviceHostReady = {
    nodePath: "node",
    hub: { origin: "http://hub.test", token: "hub-token" },
    devices: {
      list: Effect.succeed({
        devices: [
          {
            id: DeviceId.make("udid-1"),
            platform: "ios",
            name: "Phone",
            version: "27.0",
            booted: true,
            physical: false,
          },
        ],
        detail: undefined,
      }),
      boot: () => unexpected,
      attach: () => unexpected,
      shutdown: () => unexpected,
      screenshot: (device) =>
        Effect.sync(() => {
          input.screenshots.push({ hostId: input.id, deviceId: device.id });
          return VALID_PNG;
        }),
    },
    run: () => unexpected,
    helpers: { serveSimAxSettings: null, serveSimCli: null },
    ...(input.upstream ? { upstream: input.upstream } : {}),
  };
  return DeviceHost.DeviceHost.of({
    id: input.id,
    label: input.id,
    summary: Effect.succeed({
      id: input.id,
      kind: "local",
      label: input.id,
      hubInstalled: true,
      agentDeviceInstalled: true,
      platforms: [
        { platform: "ios", available: true },
        { platform: "android", available: true },
      ],
    }),
    platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
    ensureReady: () => Effect.succeed(ready),
    ensureAgentReady: () => unexpected,
    current: Effect.succeed(ready),
    stopAgent: Effect.void,
    stop: Effect.void,
  });
};

const makeProxyFixture = Effect.fn("makeProxyFixture")(function* (options?: {
  readonly upstream?: DeviceHost.DeviceHostReady["upstream"];
  readonly stream?: ReadableStream<Uint8Array>;
}) {
  const clock = yield* Clock.Clock;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const sessions = yield* SessionStore.SessionStore;
  let finalized = 0;
  const requests: string[] = [];
  const screenshots: Array<{ readonly hostId: DeviceHostId; readonly deviceId: DeviceId }> = [];
  const headers: Array<Readonly<Record<string, string>>> = [];

  const client = HttpClient.make((request, _url, signal) =>
    Effect.sync(() => {
      requests.push(request.url);
      headers.push(request.headers);
      signal.addEventListener("abort", () => {
        finalized++;
      });
      return HttpClientResponse.fromWeb(
        request,
        new Response(options?.stream ?? "frame", {
          headers: {
            "set-cookie": "upstream=1",
            "clear-site-data": '"*"',
            "content-type": "text/html",
            "content-security-policy": "script-src *",
          },
        }),
      );
    }),
  );

  const hostIds: ReadonlyArray<DeviceHostId> = [
    LOCAL_DEVICE_HOST_ID,
    DeviceHostId.make("eas"),
    DeviceHostId.make("pool"),
  ];
  const hosts = new Map(
    hostIds.map((id) => [id, makeTestDeviceHost({ id, upstream: options?.upstream, screenshots })]),
  );
  const layerDevices = Layer.effect(
    DeviceService.DeviceService,
    DeviceService.makeWithHosts(hosts),
  ).pipe(
    Layer.provide(ServerSettings.layerTest({ enableDeviceSupport: true })),
    Layer.provide(NodeCrypto.layer),
  );

  const { handler } = yield* Effect.acquireRelease(
    Effect.sync(() =>
      HttpRouter.toWebHandler(
        DeviceHubProxy.layer.pipe(
          Layer.provideMerge(Layer.succeed(Clock.Clock, clock)),
          Layer.provideMerge(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
          Layer.provideMerge(Layer.succeed(SessionStore.SessionStore, sessions)),
          Layer.provideMerge(layerDevices),
          Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, client)),
        ),
        { disableLogger: true },
      ),
    ),
    ({ dispose }) => Effect.promise(dispose),
  );

  const issueBearer = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
    auth.issueSession({ scopes });

  return {
    handler,
    auth,
    sessions,
    issueBearer,
    requests,
    screenshots,
    headers,
    finalized: () => finalized,
  };
});

it.layer(makeAuthLayer("t2-device-hub-proxy-"))("device hub proxy", (it) => {
  it.effect("releases the upstream response after forwarding its body and strips tickets", () =>
    Effect.gen(function* () {
      const { handler, auth, issueBearer, requests, finalized } = yield* makeProxyFixture();
      const session = yield* issueBearer([AuthOrchestrationReadScope]);
      const { ticket } = yield* auth.issueWebSocketTicket(session, { use: "media" });
      const response = yield* Effect.promise(() =>
        handler(
          new Request(
            `http://t3.test/api/device-hub/api/devices?wsTicket=${encodeURIComponent(Redacted.value(ticket))}`,
          ),
        ),
      );
      expect(response.status).toBe(200);
      expect(yield* Effect.promise(() => response.text())).toBe("frame");
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(response.headers.get("clear-site-data")).toBeNull();
      // Opened as a page, a hub response gets an opaque origin and no script.
      expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(requests).toEqual(["http://hub.test/api/devices"]);
      expect(finalized()).toBe(1);
    }),
  );

  it.effect("stops an open HTTP stream and releases its upstream on session invalidation", () =>
    Effect.gen(function* () {
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => controller.enqueue(new Uint8Array([1])),
      });
      const { handler, sessions, issueBearer, finalized } = yield* makeProxyFixture({ stream });
      const session = yield* issueBearer([AuthOrchestrationReadScope]);
      const response = yield* Effect.promise(() =>
        handler(
          new Request("http://t3.test/api/device-hub/vendor/serve-sim/helper/device/stream.avcc", {
            headers: { authorization: `Bearer ${session.token}` },
          }),
        ),
      );
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      expect(yield* Effect.promise(() => reader.read())).toEqual({
        done: false,
        value: new Uint8Array([1]),
      });
      yield* sessions.revoke(session.sessionId);
      expect((yield* Effect.promise(() => reader.read())).done).toBe(true);
      expect(finalized()).toBe(1);
    }),
  );

  it.effect("rejects input socket /vendor/serve-sim/helper/ws for a read-only session", () =>
    Effect.gen(function* () {
      const { handler, issueBearer, requests } = yield* makeProxyFixture();
      const session = yield* issueBearer([AuthOrchestrationReadScope]);
      const response = yield* Effect.promise(() =>
        handler(
          new Request("http://t3.test/api/device-hub/vendor/serve-sim/helper/ws", {
            headers: {
              upgrade: "websocket",
              authorization: `Bearer ${session.token}`,
            },
          }),
        ),
      );
      expect(response.status).toBe(403);
      expect(requests).toEqual([]);
    }),
  );

  it.effect("requires operate scope for stream tuning", () =>
    Effect.gen(function* () {
      const { handler, issueBearer } = yield* makeProxyFixture();
      const readOnly = yield* issueBearer([AuthOrchestrationReadScope]);
      const operator = yield* issueBearer([AuthOrchestrationOperateScope]);
      const path = "http://t3.test/api/device-hub/vendor/serve-emu/api/stream-settings";
      const rejected = yield* Effect.promise(() =>
        handler(
          new Request(path, {
            method: "POST",
            headers: { authorization: `Bearer ${readOnly.token}` },
          }),
        ),
      );
      expect(rejected.status).toBe(403);
      const allowed = yield* Effect.promise(() =>
        handler(
          new Request(path, {
            method: "POST",
            headers: { authorization: `Bearer ${operator.token}` },
          }),
        ),
      );
      expect(allowed.status).toBe(200);
      yield* Effect.promise(() => allowed.text());
    }),
  );

  it.effect("reads Android fold state but requires operate scope to change it", () =>
    Effect.gen(function* () {
      const path = "http://t3.test/api/device-hub/vendor/serve-emu/api/fold?device=emulator-5554";
      const reader = yield* makeProxyFixture();
      const readSession = yield* reader.issueBearer([AuthOrchestrationReadScope]);
      const read = yield* Effect.promise(() =>
        reader.handler(
          new Request(path, { headers: { authorization: `Bearer ${readSession.token}` } }),
        ),
      );
      expect(read.status).toBe(200);
      yield* Effect.promise(() => read.text());
      expect(reader.requests).toEqual([
        "http://hub.test/vendor/serve-emu/api/fold?device=emulator-5554",
      ]);
      const denied = yield* Effect.promise(() =>
        reader.handler(
          new Request(path, {
            method: "POST",
            headers: { authorization: `Bearer ${readSession.token}` },
            body: '{"posture":"closed"}',
          }),
        ),
      );
      expect(denied.status).toBe(403);
      expect(reader.requests).toHaveLength(1);

      const operator = yield* makeProxyFixture();
      const operatorSession = yield* operator.issueBearer([AuthOrchestrationOperateScope]);
      const changed = yield* Effect.promise(() =>
        operator.handler(
          new Request(path, {
            method: "POST",
            headers: { authorization: `Bearer ${operatorSession.token}` },
            body: '{"posture":"closed"}',
          }),
        ),
      );
      expect(changed.status).toBe(200);
      yield* Effect.promise(() => changed.text());
      expect(operator.requests).toEqual([
        "http://hub.test/vendor/serve-emu/api/fold?device=emulator-5554",
      ]);
    }),
  );

  it.effect("presents fold changes from an HTTPS client as same-origin hub requests", () =>
    Effect.gen(function* () {
      const { handler, issueBearer, headers } = yield* makeProxyFixture();
      const session = yield* issueBearer([AuthOrchestrationOperateScope]);
      const response = yield* Effect.promise(() =>
        handler(
          new Request(
            "https://relay.test/api/device-hub/vendor/serve-emu/api/fold?device=emulator-5554",
            {
              method: "POST",
              headers: {
                origin: "https://relay.test",
                "x-forwarded-proto": "https",
                authorization: `Bearer ${session.token}`,
              },
              body: '{"posture":"opened"}',
            },
          ),
        ),
      );
      expect(response.status).toBe(200);
      yield* Effect.promise(() => response.text());
      expect(headers).toHaveLength(1);
      expect(headers[0]?.origin).toBe("http://hub.test");
      expect(headers[0]?.authorization).toBe("Bearer hub-token");
      expect(headers[0]).not.toHaveProperty("x-forwarded-proto");
    }),
  );

  it.effect("lets a viewer negotiate a WebRTC stream with read scope", () =>
    Effect.gen(function* () {
      const { handler, issueBearer, requests, headers } = yield* makeProxyFixture();
      const session = yield* issueBearer([AuthOrchestrationReadScope]);
      const offer = yield* Effect.promise(() =>
        handler(
          new Request("http://t3.test/api/device-hub/vendor/serve-sim/helper/udid-1/webrtc/offer", {
            method: "POST",
            headers: {
              authorization: `Bearer ${session.token}`,
              "content-type": "application/json",
            },
            body: '{"type":"offer"}',
          }),
        ),
      );
      expect(offer.status).toBe(200);
      yield* Effect.promise(() => offer.text());
      expect(requests).toEqual(["http://hub.test/vendor/serve-sim/helper/udid-1/webrtc/offer"]);
      expect(headers[0]?.["content-type"]).toBe("application/json");
    }),
  );

  it.effect(
    "lets a viewer read Android stream capabilities and signal WebRTC with read scope",
    () =>
      Effect.gen(function* () {
        const { handler, issueBearer, requests } = yield* makeProxyFixture();
        const session = yield* issueBearer([AuthOrchestrationReadScope]);
        const authHeader = { authorization: `Bearer ${session.token}` };
        const hub = "http://t3.test/api/device-hub/vendor/serve-emu";
        const api = yield* Effect.promise(() =>
          handler(new Request(`${hub}/api?device=session-1`, { headers: authHeader })),
        );
        expect(api.status).toBe(200);
        yield* Effect.promise(() => api.text());
        for (const action of ["offer", "close"]) {
          const signal = yield* Effect.promise(() =>
            handler(
              new Request(`${hub}/webrtc/${action}?device=session-1`, {
                method: "POST",
                headers: { ...authHeader, "content-type": "application/json" },
                body: '{"sessionId":"viewer"}',
              }),
            ),
          );
          expect(signal.status).toBe(200);
          yield* Effect.promise(() => signal.text());
        }
        expect(requests).toEqual([
          "http://hub.test/vendor/serve-emu/api?device=session-1",
          "http://hub.test/vendor/serve-emu/webrtc/offer?device=session-1",
          "http://hub.test/vendor/serve-emu/webrtc/close?device=session-1",
        ]);
        expect(
          (yield* Effect.promise(() =>
            handler(new Request(`${hub}/api`, { method: "POST", headers: authHeader })),
          )).status,
        ).toBe(405);
        expect(
          (yield* Effect.promise(() =>
            handler(new Request(`${hub}/webrtc/offer`, { headers: authHeader })),
          )).status,
        ).toBe(405);
      }),
  );

  it.effect("sends requests a host routes itself to its upstream with its credentials", () =>
    Effect.gen(function* () {
      const { handler, issueBearer, requests, headers } = yield* makeProxyFixture({
        upstream: (hubPath, search) =>
          Effect.succeed(
            hubPath === "/vendor/serve-sim/api"
              ? {
                  url: `https://session.test${hubPath.slice("/vendor/serve-sim".length)}?${search}`,
                  headers: { authorization: "Bearer session-token" },
                  protocols: [],
                }
              : null,
          ),
      });
      const session = yield* issueBearer([AuthOrchestrationReadScope]);
      const routed = yield* Effect.promise(() =>
        handler(
          new Request(
            "http://t3.test/api/device-hub/vendor/serve-sim/api?device=udid-1&hostId=eas",
            { headers: { authorization: `Bearer ${session.token}` } },
          ),
        ),
      );
      expect(routed.status).toBe(200);
      expect(routed.headers.get("set-cookie")).toBeNull();
      yield* Effect.promise(() => routed.text());
      expect(requests).toEqual(["https://session.test/api?device=udid-1"]);
      expect(headers[0]?.authorization).toBe("Bearer session-token");
      const unrouted = yield* Effect.promise(() =>
        handler(
          new Request("http://t3.test/api/device-hub/vendor/serve-sim/helper/udid-2/stream.mjpeg", {
            headers: { authorization: `Bearer ${session.token}` },
          }),
        ),
      );
      expect(unrouted.status).toBe(404);
      expect(requests).toHaveLength(1);
    }),
  );

  it.effect("never forwards the vendor shell endpoint", () =>
    Effect.gen(function* () {
      const { handler, issueBearer, requests } = yield* makeProxyFixture();
      const session = yield* issueBearer([AuthOrchestrationOperateScope]);
      const response = yield* Effect.promise(() =>
        handler(
          new Request("http://t3.test/api/device-hub/vendor/serve-sim/exec", {
            method: "POST",
            headers: { authorization: `Bearer ${session.token}` },
          }),
        ),
      );
      expect(response.status).toBe(404);
      expect(requests).toEqual([]);
    }),
  );

  it.effect("captures serve-sim screenshots through hosts with their own stream routing", () =>
    Effect.gen(function* () {
      const { handler, issueBearer, requests, screenshots } = yield* makeProxyFixture({
        upstream: () => Effect.succeed(null),
      });
      const session = yield* issueBearer([AuthOrchestrationReadScope]);
      const response = yield* Effect.promise(() =>
        handler(
          new Request(
            "http://t3.test/api/device-hub/vendor/serve-sim/api/screenshot?device=udid-1&hostId=pool",
            {
              method: "POST",
              headers: { authorization: `Bearer ${session.token}` },
            },
          ),
        ),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("image/png");
      expect(new Uint8Array(yield* Effect.promise(() => response.arrayBuffer()))).toEqual(
        VALID_PNG,
      );
      expect(requests).toEqual([]);
      expect(screenshots).toEqual([{ hostId: "pool", deviceId: "udid-1" }]);
    }),
  );

  it.effect("translates missing authentication credentials to HTTP 401", () =>
    Effect.gen(function* () {
      const { handler, requests } = yield* makeProxyFixture();
      const response = yield* Effect.promise(() =>
        handler(new Request("http://t3.test/api/device-hub/api/devices")),
      );
      expect(response.status).toBe(401);
      expect(requests).toEqual([]);
    }),
  );
});

it.effect(
  "translates internal session credential validation failures to HTTP 500 without leaking diagnostics",
  () =>
    Effect.gen(function* () {
      const { handler, issueBearer, requests } = yield* makeProxyFixture();
      const session = yield* issueBearer([AuthOrchestrationReadScope]);
      const sql = yield* SqlClient.SqlClient;
      yield* sql`DROP TABLE auth_sessions`;
      const response = yield* Effect.promise(() =>
        handler(
          new Request("http://t3.test/api/device-hub/api/devices", {
            headers: { authorization: `Bearer ${session.token}` },
          }),
        ),
      );
      expect(response.status).toBe(500);
      const body = yield* Effect.promise(() => response.text());
      expect(body).not.toContain("auth_sessions");
      expect(body).not.toContain("no such table");
      expect(requests).toEqual([]);
    }).pipe(Effect.provide(makeAuthLayer("t2-device-hub-proxy-500-"))),
);

it.effect("rejects unsupported Duo routes", () =>
  Effect.gen(function* () {
    const { handler, issueBearer, requests } = yield* makeProxyFixture();
    const session = yield* issueBearer([AuthOrchestrationReadScope]);
    const response = yield* Effect.promise(() =>
      handler(
        new Request(
          "http://t3.test/api/device-hub/vendor/serve-sim/helper/duo/panel/1/webrtc/offer",
          { headers: { authorization: `Bearer ${session.token}` } },
        ),
      ),
    );
    expect(response.status).toBe(404);
    expect(requests).toEqual([]);
  }).pipe(Effect.provide(makeAuthLayer("t2-device-hub-proxy-duo-"))),
);
