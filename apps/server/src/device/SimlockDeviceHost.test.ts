import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DeviceId,
  type DeviceServiceState,
  type SimlockDeviceHostConfig,
} from "@t3tools/contracts/device";
import { SecretProviderId } from "@t3tools/contracts/secretReference";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import type * as DeviceHost from "./DeviceHost.ts";
import * as DeviceService from "./DeviceService.ts";
import * as SimlockDeviceHost from "./SimlockDeviceHost.ts";

const GATEWAY = "https://simlock.test:4700";

const config = (overrides: Partial<SimlockDeviceHostConfig> = {}): SimlockDeviceHostConfig => ({
  kind: "simlock",
  id: "pool",
  label: "Device pool",
  gatewayUrl: `${GATEWAY}/`,
  agentToken: "agent-token",
  maxLeases: 2,
  maxLeaseMinutes: 60,
  ...overrides,
});

const CATALOG = {
  platforms: [
    {
      platform: "ios",
      modelRuntimes: { "iPhone 17 Pro": ["27.0"], "Apple TV 4K": ["27.0"], "iPhone 12": [] },
      modelClasses: { "iPhone 17 Pro": "phone", "Apple TV 4K": "tv", "iPhone 12": "phone" },
    },
    {
      platform: "android",
      modelRuntimes: { "Pixel 9": ["36"], "Pixel 8": ["36"] },
      modelWorkers: { "Pixel 9": ["worker-a"], "Pixel 8": [] },
    },
  ],
};

/** The gateway's HTTP API and T3's agent-device CLI, recording what was asked of them. */
const fakePool = (
  options: {
    /** What the agent-device CLI prints before exiting 1 from `open`. */
    readonly failOpen?: unknown;
    /** What `GET /v1/status` answers; no enrolled phones by default. */
    readonly status?: unknown;
    /** What `GET /v1/leases/<id>` answers; the `GET /v1/leases` list carries no `udid`. */
    readonly leases?: ReadonlyArray<{
      readonly id: string;
      readonly udid: string;
      readonly address?: string;
    }>;
    /** Holds back the answer to `GET /v1/leases/<id>`. */
    readonly identified?: Deferred.Deferred<void>;
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const requests: Array<string> = [];
    const commands: Array<{ readonly args: ReadonlyArray<string>; readonly cwd?: string }> = [];
    let leases = 0;
    let renewStatus = 200;
    let statusCode = 200;
    const http = HttpClient.make((request) =>
      Effect.gen(function* () {
        const url = new URL(request.url);
        requests.push(`${request.method} ${url.pathname}`);
        const json = (body: unknown, status = 200) =>
          HttpClientResponse.fromWeb(request, Response.json(body, { status }));
        if (request.headers.authorization !== "Bearer agent-token")
          return json({ error: { code: "UNAUTHENTICATED", message: "Unknown bearer token" } }, 401);
        if (url.pathname === "/v1/catalog") return json(CATALOG);
        if (url.pathname === "/v1/status") return json(options.status ?? {}, statusCode);
        if (url.pathname.endsWith("/renew")) return json({}, renewStatus);
        const lease = options.leases?.find(({ id }) => url.pathname === `/v1/leases/${id}`);
        if (request.method === "GET" && lease) {
          if (options.identified) yield* Deferred.await(options.identified);
          return json({ lease });
        }
        if (request.method === "DELETE") return json({}, 202);
        return json({}, 404);
      }),
    );
    const runner = ProcessRunner.ProcessRunner.of({
      run: (input) =>
        Effect.gen(function* () {
          const args = input.args.slice(1);
          commands.push({ args, ...(input.cwd ? { cwd: input.cwd } : {}) });
          const command = args[0];
          const session = args[args.indexOf("--session") + 1]!;
          const configFile = args[args.indexOf("--config") + 1]!;
          const stateDir = (
            JSON.parse(yield* fs.readFileString(configFile)) as { stateDir: string }
          ).stateDir;
          if ((yield* HostProcess.Platform) !== "win32") {
            let parent = stateDir;
            for (let i = 0; i < 4; i++) {
              expect((yield* fs.stat(parent)).mode & 0o777).toBe(0o700);
              parent = path.dirname(parent);
            }
          }
          if (command === "open") {
            if (options.failOpen) {
              return {
                stdout: JSON.stringify(options.failOpen),
                stderr: "",
                code: ChildProcessSpawner.ExitCode(1),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }
            const dir = path.join(stateDir, "remote-connections");
            yield* fs.makeDirectory(dir, { recursive: true });
            yield* fs.writeFileString(
              path.join(dir, `${session}.json`),
              JSON.stringify({ leaseId: `lease-${++leases}` }),
            );
          }
          if (command === "screenshot") yield* fs.writeFile(args[1]!, new Uint8Array([1, 2, 3]));
          return {
            stdout: "{}",
            stderr: "",
            code: ChildProcessSpawner.ExitCode(0),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          };
        }).pipe(Effect.orDie),
    });
    const ran = (command: string) => commands.filter(({ args }) => args[0] === command);
    return {
      http,
      runner,
      requests,
      ran,
      endLeases: () => {
        renewStatus = 404;
      },
      setStatusCode: (next: number) => {
        statusCode = next;
      },
    };
  });

const makeSecretResolver = (values: Record<string, string> = {}) =>
  Layer.succeed(SecretResolver.SecretResolver, {
    read: (references) =>
      Effect.succeed(references.map((reference) => values[reference.reference])),
    invalidate: () => Effect.void,
    label: (provider) => Effect.succeed(provider),
  });

const layerWith = (secrets: Layer.Layer<SecretResolver.SecretResolver>) =>
  Layer.mergeAll(
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-simlock-host-" }),
    secrets,
  ).pipe(Layer.provideMerge(NodeServices.layer));

const layer = layerWith(makeSecretResolver());

const tokenSource = { provider: SecretProviderId.make("homelab"), reference: "simlock#token" };

const makeHost = (
  pool: Effect.Success<ReturnType<typeof fakePool>>,
  hostConfig: SimlockDeviceHostConfig,
  scope: Scope.Scope,
  savedConfig: Effect.Effect<SimlockDeviceHostConfig | undefined> = Effect.succeed(hostConfig),
  onLeaseEnded: Effect.Effect<void> = Effect.void,
  onLeaseIdentified: Effect.Effect<void> = Effect.void,
) =>
  SimlockDeviceHost.make(
    hostConfig,
    Effect.succeed({ nodePath: "node", entryPath: "/tools/agent-device.mjs" }),
    savedConfig,
    onLeaseEnded,
    onLeaseIdentified,
  ).pipe(
    Effect.provideService(HttpClient.HttpClient, pool.http),
    Effect.provideService(ProcessRunner.ProcessRunner, pool.runner),
    Effect.provideService(Scope.Scope, scope),
  );

/** This machine, discovering `devices` on its own next to the pool. */
const localHost = Effect.fnUntraced(function* (
  pool: DeviceHost.DeviceHost["Service"],
  devices: ReadonlyArray<DeviceHost.HostDevice>,
) {
  const { leasedUdids: _, ...base } = pool;
  const poolReady = yield* pool.ensureReady(() => Effect.void);
  const ready: DeviceHost.DeviceHostReady = {
    ...poolReady,
    devices: {
      ...poolReady.devices,
      list: Effect.succeed({ devices, detail: undefined }),
      endsDevices: false,
    },
  };
  return {
    ...base,
    id: "local",
    label: "This machine",
    summary: Effect.succeed({
      id: "local",
      label: "This machine",
      kind: "local",
      platforms: [{ platform: "ios", available: true }],
      hubInstalled: true,
      agentDeviceInstalled: true,
    }),
    ensureReady: () => Effect.succeed(ready),
    current: Effect.succeed(ready),
  } satisfies DeviceHost.DeviceHost["Service"];
});

const simulator = (id: string, name: string): DeviceHost.HostDevice => ({
  id,
  name,
  platform: "ios",
  version: "iOS 27.0",
  booted: true,
  physical: false,
});

const running = (state: DeviceServiceState) =>
  state.devices
    .filter((device) => device.booted)
    .map((device) => `${device.hostId}: ${device.name}`)
    .sort();

describe("Simlock device host", () => {
  it.effect("leases a pool device for agents and serves its screen and input to the panel", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const server = yield* ServerConfig.ServerConfig;
      const legacy = path.join(server.stateDir, "device", "simlock", "pool");
      yield* fs.makeDirectory(legacy, { recursive: true });
      if ((yield* HostProcess.Platform) !== "win32") yield* fs.chmod(legacy, 0o775);
      const workspace = yield* fs.makeTempDirectoryScoped();
      const scope = yield* Scope.make();
      const host = yield* makeHost(pool, config(), scope);
      const ready = yield* host.ensureReady(() => Effect.void);

      const catalog = (yield* ready.devices.list).devices;
      // Only models a worker can make right now, and only phones and tablets.
      expect(catalog.map((device) => [device.id, device.version])).toEqual([
        ["simlock:ios:iPhone 17 Pro", "iOS 27.0"],
        ["simlock:android:Pixel 9", "Android 36"],
      ]);

      const leaseId = yield* ready.devices.boot(catalog[1]!, { workspaceRoot: workspace });
      expect(leaseId).toBe("lease-1");
      const [open] = pool.ran("open");
      expect(open?.args.slice(0, 5)).toEqual([
        "open",
        "--platform",
        "android",
        "--device",
        "Pixel 9",
      ]);
      expect(open?.cwd).toBe(yield* fs.realPath(workspace));
      expect(pool.ran("connect")[0]?.args).toContain(`${GATEWAY}/v1/agent-device`);

      const binding = yield* ready.devices.agentEndpoint!(leaseId);
      expect(binding).toMatchObject({
        baseUrl: `${GATEWAY}/v1/agent-device`,
        token: "agent-token",
        agentDeviceId: null,
        session: open?.args[open.args.indexOf("--session") + 1],
        installDirectory: yield* fs.realPath(workspace),
      });
      expect((yield* ready.devices.list).devices.at(-1)).toMatchObject({
        id: "lease-1",
        name: "Pixel 9",
        booted: true,
      });

      expect(
        yield* ready.upstream!(
          "/vendor/serve-sim/helper/lease-1/stream.avcc",
          new URLSearchParams(),
        ),
      ).toEqual({
        url: `${GATEWAY}/v1/leases/lease-1/stream`,
        headers: { authorization: "Bearer agent-token" },
        protocols: [],
      });
      expect(
        yield* ready.upstream!(
          "/vendor/serve-sim/helper/ws",
          new URLSearchParams({ device: "lease-1" }),
        ),
      ).toEqual({
        url: `${GATEWAY}/v1/leases/lease-1/input`,
        headers: { authorization: "Bearer agent-token" },
        protocols: [],
      });
      expect(
        yield* ready.upstream!("/vendor/serve-sim/helper/lease-1/config", new URLSearchParams()),
      ).toBeNull();
      expect(
        yield* ready.upstream!(
          "/vendor/serve-sim/helper/ws",
          new URLSearchParams({ device: "lease-2" }),
        ),
      ).toBeNull();
      expect([...(yield* ready.devices.screenshot({ ...catalog[1]!, id: leaseId }))]).toEqual([
        1, 2, 3,
      ]);

      yield* ready.devices.shutdown({ id: leaseId, platform: "android" });
      expect(pool.ran("close")).toHaveLength(1);
      expect((yield* ready.devices.list).devices.some((device) => device.booted)).toBe(false);
      yield* Scope.close(scope, Exit.void);
      expect(pool.ran("close")).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("offers enrolled phones on usable workers and leases one as a physical device", () =>
    Effect.gen(function* () {
      const phone = (model: string, overrides: Record<string, unknown> = {}) => ({
        spec: { platform: "ios", model, osVersion: "26.1" },
        state: "ready",
        physical: true,
        class: "phone",
        workerId: "worker-a",
        ...overrides,
      });
      const pool = yield* fakePool({
        status: {
          workers: [
            { id: "worker-a", connection: "connected", drained: false },
            { id: "worker-b", connection: "connected", drained: true },
          ],
          devices: [
            phone("iPhone 15", {
              spec: { platform: "ios", model: "iPhone 15", osVersion: "18.6:beta" },
            }),
            phone("iPhone 13", { state: "absent" }),
            phone("iPhone 14", { workerId: "worker-b" }),
            phone("Apple Watch", { class: "watch" }),
          ],
        },
      });
      pool.setStatusCode(503);
      const scope = yield* Scope.make();
      const host = yield* makeHost(pool, config(), scope);
      const ready = yield* host.ensureReady(() => Effect.void);
      const names = (devices: ReadonlyArray<{ readonly name: string; readonly version: string }>) =>
        devices.map((device) => `${device.name} ${device.version}`);

      // A gateway that cannot list phones still offers its simulators, and the next listing retries.
      expect(names((yield* ready.devices.list).devices)).toEqual([
        "iPhone 17 Pro iOS 27.0",
        "Pixel 9 Android 36",
      ]);
      pool.setStatusCode(200);
      const devices = (yield* ready.devices.list).devices;
      expect(names(devices)).toEqual([
        "iPhone 17 Pro iOS 27.0",
        "Pixel 9 Android 36",
        "iPhone 15 iOS 18.6:beta",
      ]);

      yield* ready.devices.boot(devices.find((device) => device.physical)!);
      expect(pool.ran("open")[0]?.args.slice(0, 8)).toEqual([
        "open",
        "--platform",
        "ios",
        "--device",
        "iPhone 15",
        "--physical",
        "--os",
        "18.6:beta",
      ]);
      expect((yield* ready.devices.list).devices.find((device) => device.booted)).toMatchObject({
        name: "iPhone 15",
        physical: true,
      });
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("caps leases at the limit", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const scope = yield* Scope.make();
      const host = yield* makeHost(pool, config({ maxLeases: 1 }), scope);
      const ready = yield* host.ensureReady(() => Effect.void);
      const [iphone] = (yield* ready.devices.list).devices;
      yield* ready.devices.boot(iphone!);

      const refused = yield* ready.devices.boot(iphone!).pipe(Effect.flip);
      expect(refused.message).toContain("limited to 1 device");
      expect(pool.ran("open")).toHaveLength(1);
      yield* Scope.close(scope, Exit.void);
      expect(pool.ran("close")).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("sends saved and machine tokens only to the gateway each belongs to", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const availability = (baseUrl: string) =>
        Effect.gen(function* () {
          const scope = yield* Scope.make();
          const host = yield* makeHost(pool, config({ agentToken: "" }), scope).pipe(
            Effect.provideService(HostProcess.Environment, {
              AGENT_DEVICE_DAEMON_BASE_URL: baseUrl,
              AGENT_DEVICE_DAEMON_AUTH_TOKEN: "agent-token",
            }),
          );
          const result = yield* host.platformAvailability("ios");
          yield* Scope.close(scope, Exit.void);
          return result;
        });

      expect(
        yield* SimlockDeviceHost.resolveSimlockToken(
          yield* SecretResolver.SecretResolver,
          "https://elsewhere.example:4700",
          config({ agentToken: "saved-token" }),
          {},
        ),
      ).toBeNull();

      expect(yield* availability(`${GATEWAY}/v1/agent-device`)).toEqual({
        platform: "ios",
        available: true,
      });
      const requests = pool.requests.length;
      expect(yield* availability("https://elsewhere.example:4700/v1/agent-device")).toEqual({
        platform: "ios",
        available: false,
        reason: "Add an agent token for Device pool in Settings.",
      });
      expect(pool.requests).toHaveLength(requests);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("does not send a token saved for a gateway that replaced its own", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const scope = yield* Scope.make();
      const host = yield* makeHost(
        pool,
        config({ agentToken: tokenSource }),
        scope,
        Effect.succeed(
          config({ gatewayUrl: "https://elsewhere.example:4700", agentToken: tokenSource }),
        ),
      );
      expect(yield* host.platformAvailability("ios")).toEqual({
        platform: "ios",
        available: false,
        reason: "Add an agent token for Device pool in Settings.",
      });
      expect(pool.requests).toEqual([]);
      yield* Scope.close(scope, Exit.void);
    }).pipe(
      Effect.scoped,
      Effect.provide(layerWith(makeSecretResolver({ "simlock#token": "agent-token" }))),
    ),
  );

  it.effect("fails instead of using this machine's token when its secret cannot be read", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const scope = yield* Scope.make();
      const host = yield* makeHost(pool, config({ agentToken: tokenSource }), scope).pipe(
        Effect.provideService(HostProcess.Environment, {
          AGENT_DEVICE_DAEMON_BASE_URL: `${GATEWAY}/v1/agent-device`,
          AGENT_DEVICE_DAEMON_AUTH_TOKEN: "agent-token",
        }),
      );
      const availability = yield* host.platformAvailability("ios");
      expect(availability.available).toBe(false);
      expect(availability.reason).toContain('secret provider "homelab"');
      expect(pool.requests).toEqual([]);
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("closes the session of a failed open so no lease is left behind", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool({
        failOpen: { error: { message: "No device matches.", hint: "Retry." } },
      });
      const scope = yield* Scope.make();
      const host = yield* makeHost(pool, config(), scope);
      const ready = yield* host.ensureReady(() => Effect.void);
      const [iphone] = (yield* ready.devices.list).devices;
      const failure = yield* ready.devices.boot(iphone!).pipe(Effect.flip);
      expect(String(failure.cause)).toContain("No device matches. Retry.");
      expect(pool.ran("close")).toHaveLength(1);
      // The failed open freed its slot.
      const retry = yield* ready.devices.boot(iphone!).pipe(Effect.flip);
      expect(String(retry.cause)).toContain("No device matches. Retry.");
      yield* Scope.close(scope, Exit.void);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("keeps a watched lease renewed and stops listing it once Simlock ends it", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const scope = yield* Scope.make();
      const host = yield* makeHost(pool, config(), scope);
      const ready = yield* host.ensureReady(() => Effect.void);
      const [iphone] = (yield* ready.devices.list).devices;
      const leaseId = yield* ready.devices.boot(iphone!);

      yield* TestClock.adjust("2 minutes");
      expect(pool.requests).toContain(`POST /v1/leases/${leaseId}/renew`);
      expect((yield* ready.devices.list).devices.some((device) => device.id === leaseId)).toBe(
        true,
      );

      pool.endLeases();
      yield* TestClock.adjust("2 minutes");
      expect((yield* ready.devices.list).devices.some((device) => device.id === leaseId)).toBe(
        false,
      );
      yield* Scope.close(scope, Exit.void);
      expect(pool.ran("close")).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("holds a lease for its full maximum age, then returns it and reports it ended", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const ended = yield* Deferred.make<void>();
      const host = yield* makeHost(
        pool,
        config({ maxLeaseMinutes: 5 }),
        yield* Scope.make(),
        undefined,
        Deferred.succeed(ended, undefined),
      );
      const ready = yield* host.ensureReady(() => Effect.void);
      const [iphone] = (yield* ready.devices.list).devices;
      yield* ready.devices.boot(iphone!);

      yield* TestClock.adjust("299 seconds");
      expect(pool.ran("close")).toHaveLength(0);
      expect(yield* Deferred.isDone(ended)).toBe(false);
      yield* TestClock.adjust("1 second");
      expect(pool.ran("close")).toHaveLength(1);
      yield* Deferred.await(ended);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.effect("finds a lease by the pool model it was opened as, unless two leases share it", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool();
      const host = yield* makeHost(pool, config(), yield* Scope.make());
      const service = yield* DeviceService.makeWithHosts(new Map([["pool", host]]));
      const threadId = ThreadId.make("thread");
      const deviceId = DeviceId.make("simlock:ios:iPhone 17 Pro");
      const open = { threadId, hostId: "pool", deviceId, platform: "ios" } as const;
      expect((yield* service.open(open)).deviceId).toBe("lease-1");
      expect((yield* service.open(open)).deviceId).toBe("lease-2");

      expect(Option.isNone(yield* service.locateSession({ threadId, deviceId }))).toBe(true);
      const ambiguous = yield* service
        .close({ threadId, deviceId, shutdown: true })
        .pipe(Effect.flip);
      expect(ambiguous.message).toContain("no shutdown was attempted");
      expect((yield* service.state).sessions).toHaveLength(2);

      yield* service.close({ threadId, deviceId: DeviceId.make("lease-2"), shutdown: true });
      yield* service.open({ ...open, deviceId: DeviceId.make("lease-1") });
      const located = yield* service.locateSession({ threadId, deviceId });
      expect(Option.getOrUndefined(located)?.deviceId).toBe("lease-1");
      yield* service.close({ threadId, deviceId, shutdown: true });
      expect((yield* service.state).sessions).toEqual([]);
      expect(pool.ran("close")).toHaveLength(2);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          layer,
          NodeCrypto.layer,
          ServerSettings.layerTest({ enableDeviceSupport: true, enableAgentDeviceAccess: true }),
        ),
      ),
    ),
  );

  it.effect("lists a leased simulator once when this machine also discovers it", () =>
    Effect.gen(function* () {
      const udid = "6F1D2A8C-3B4E-4F7A-9C2D-8E5B1A7F3C90";
      const pool = yield* fakePool({ leases: [{ id: "lease-1", udid }] });
      const identified = yield* Deferred.make<void>();
      const host = yield* makeHost(
        pool,
        config(),
        yield* Scope.make(),
        undefined,
        undefined,
        Deferred.succeed(identified, undefined),
      );
      const local = yield* localHost(host, [
        simulator(udid, "simlock-6f1d2a8c"),
        simulator("own-udid", "My iPhone"),
      ]);
      const service = yield* DeviceService.makeWithHosts(
        new Map([
          ["local", local],
          ["pool", host],
        ]),
      );
      yield* service.open({
        threadId: ThreadId.make("thread"),
        hostId: "pool",
        deviceId: DeviceId.make("simlock:ios:iPhone 17 Pro"),
        platform: "ios",
      });
      yield* Deferred.await(identified);

      expect(running(yield* service.list)).toEqual(["local: My iPhone", "pool: iPhone 17 Pro"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          layer,
          NodeCrypto.layer,
          ServerSettings.layerTest({ enableDeviceSupport: true, enableAgentDeviceAccess: true }),
        ),
      ),
    ),
  );

  it.effect("drops the other row when the gateway names the simulator after it was listed", () =>
    Effect.gen(function* () {
      const identified = yield* Deferred.make<void>();
      const dropped = yield* Deferred.make<void>();
      const pool = yield* fakePool({ leases: [{ id: "lease-1", udid: "udid-1" }], identified });
      const hosts = new Map<string, DeviceHost.DeviceHost["Service"]>();
      const service = yield* DeviceService.makeWithHosts(hosts);
      const host = yield* makeHost(
        pool,
        config(),
        yield* Scope.make(),
        undefined,
        undefined,
        service.dropLeasedDevices.pipe(Effect.andThen(Deferred.succeed(dropped, undefined))),
      );
      hosts.set("local", yield* localHost(host, [simulator("udid-1", "simlock-1")]));
      hosts.set("pool", host);
      yield* service.open({
        threadId: ThreadId.make("thread"),
        hostId: "pool",
        deviceId: DeviceId.make("simlock:ios:iPhone 17 Pro"),
        platform: "ios",
      });
      expect(running(yield* service.list)).toEqual(["local: simlock-1", "pool: iPhone 17 Pro"]);

      yield* Deferred.succeed(identified, undefined);
      yield* Deferred.await(dropped);
      expect(running(yield* service.state)).toEqual(["pool: iPhone 17 Pro"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          layer,
          NodeCrypto.layer,
          ServerSettings.layerTest({ enableDeviceSupport: true, enableAgentDeviceAccess: true }),
        ),
      ),
    ),
  );

  it.effect("keeps another machine's emulator with a leased one's adb serial and AVD name", () =>
    Effect.gen(function* () {
      const pool = yield* fakePool({
        leases: [{ id: "lease-1", udid: "copy-1", address: "emulator-5586" }],
      });
      const host = yield* makeHost(pool, config(), yield* Scope.make());
      const local = yield* localHost(host, [
        { ...simulator("emulator-5586", "simlock"), platform: "android", version: "Android 16" },
      ]);
      const service = yield* DeviceService.makeWithHosts(
        new Map([
          ["local", local],
          ["pool", host],
        ]),
      );
      yield* service.open({
        threadId: ThreadId.make("thread"),
        hostId: "pool",
        deviceId: DeviceId.make("simlock:android:Pixel 9"),
        platform: "android",
      });

      expect(running(yield* service.list)).toEqual(["local: simlock", "pool: Pixel 9"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          layer,
          NodeCrypto.layer,
          ServerSettings.layerTest({ enableDeviceSupport: true, enableAgentDeviceAccess: true }),
        ),
      ),
    ),
  );
});
