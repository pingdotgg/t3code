import { describe, expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  DeviceId,
  DeviceOperationError,
  LOCAL_DEVICE_HOST_ID,
  type DeviceSummary,
  type SshDeviceHostConfig,
} from "@t3tools/contracts/device";
import type { ServerSettings as Settings } from "@t3tools/contracts/settings";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DeviceHost from "./DeviceHost.ts";
import { makeDeviceHubOperations } from "./DeviceHubOperations.ts";
import { NodeRuntimeUnavailableError } from "@t3tools/shared/nodeRuntime";

import * as DeviceService from "./DeviceService.ts";
import { agentDeviceSession, releaseAgentDeviceSession } from "./AgentDeviceTarget.ts";

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const pngChunk = (type: string, length: number) => {
  const chunk = new Uint8Array(12 + length);
  new DataView(chunk.buffer).setUint32(0, length);
  chunk.set(new TextEncoder().encode(type), 4);
  return chunk;
};
const minimalPng = Uint8Array.from([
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

// regression: #30629 hosts with only Platform-Tools listed no connected phones
it.effect.each([{ emulatorTooling: false, adbFails: false }])(
  "lists adb-attached physical devices when the hub cannot run avdmanager (emulator tooling: $emulatorTooling, adb fails: $adbFails)",
  ({ emulatorTooling, adbFails }) =>
    Effect.gen(function* () {
      // expo-device-hub returns no Android devices at all once `avdmanager list avd` fails.
      const commands: Array<string> = [];
      const operations = makeDeviceHubOperations({
        hostId: LOCAL_DEVICE_HOST_ID,
        origin: "http://device.test",
        http: HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                simulators: [],
                emulators: [],
                errors: [
                  {
                    id: "avd",
                    message: "[android-utils] Failed to run `avdmanager list avd`:",
                    error:
                      "Error: Command failed: avdmanager list avd\nThe operation couldn’t be completed. Unable to locate a Java Runtime.",
                  },
                ],
              }),
            ),
          ),
        ),
        run: (command, args) =>
          Effect.sync(() => {
            commands.push(command);
            return command === "adb" && args.includes("devices")
              ? {
                  code: adbFails ? 1 : 0,
                  stdout:
                    "List of devices attached\nR52T10ABCDE            device usb:1-1 product:gts9wifi model:SM_X710 device:gts9wifi transport_id:1\n\n",
                  stderr: "",
                }
              : command === "adb" && args.includes("getprop")
                ? {
                    code: 0,
                    stdout:
                      "[ro.product.manufacturer]: [samsung]\n[ro.product.model]: [SM-X710]\n[ro.build.version.release]: [15]\n",
                    stderr: "",
                  }
                : { code: 0, stdout: "", stderr: "" };
          }),
        platformAvailable: (platform) => Effect.succeed(platform === "android"),
        avdsAvailable: Effect.succeed(emulatorTooling),
      });
      const listed = yield* operations.list;
      expect(commands.includes("emulator")).toBe(emulatorTooling);
      if (adbFails) {
        expect(listed.devices).toEqual([]);
        expect(listed.androidDiscoveryIncomplete).toBe(true);
        expect(listed.detail).toBe("Could not list Android devices (adb devices -l).");
        return;
      }
      expect(listed.devices).toContainEqual(
        expect.objectContaining({
          id: "R52T10ABCDE",
          platform: "android",
          booted: true,
          physical: true,
        }),
      );
      // Without emulator tooling, the failed avdmanager probe is noise.
      if (!emulatorTooling) expect(listed.detail).toBeUndefined();
    }),
);

const usedSimulator = {
  id: "used",
  name: "Used iPhone",
  version: "iOS 27.0",
  platform: "ios",
  booted: true,
  physical: false,
} as const;

// regression: #16083 hub /api/devices omits simulators that have never been booted
it.effect.each([LOCAL_DEVICE_HOST_ID, "ssh-mac"] as const)(
  "lists never-booted iOS simulators from the hub grid on %s",
  (hostId) =>
    Effect.gen(function* () {
      const requests: string[] = [];
      const operations = makeDeviceHubOperations({
        hostId,
        origin: "http://device.test",
        http: HttpClient.make((request) =>
          Effect.sync(() => {
            const path = new URL(request.url).pathname;
            requests.push(path);
            if (path === "/api/devices") {
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ simulators: [usedSimulator], emulators: [] }),
              );
            }
            if (path === "/vendor/serve-sim/grid/api") {
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  devices: [
                    { device: "USED", name: "Grid name", runtime: "iOS-27-0", state: "Booted" },
                    {
                      device: "fresh",
                      name: "Fresh iPhone",
                      runtime: "iOS-27-0",
                      state: "Shutdown",
                    },
                    { device: "watch", name: "Watch", runtime: "watchOS-27-0", state: "Shutdown" },
                  ],
                }),
              );
            }
            throw new Error(`Unexpected hub path: ${path}`);
          }),
        ),
        run: () => Effect.die("iOS discovery uses the hub"),
        platformAvailable: (platform) => Effect.succeed(platform === "ios"),
      });
      expect((yield* operations.list).devices).toEqual([
        usedSimulator,
        {
          id: "fresh",
          name: "Fresh iPhone",
          version: "iOS 27.0",
          platform: "ios",
          booted: false,
          physical: false,
        },
      ]);
      expect(requests).toEqual(["/api/devices", "/vendor/serve-sim/grid/api"]);
    }),
);

it.effect("marks iOS listing incomplete when the hub grid cannot be read", () =>
  Effect.gen(function* () {
    const operations = makeDeviceHubOperations({
      hostId: LOCAL_DEVICE_HOST_ID,
      origin: "http://device.test",
      http: HttpClient.make((request) =>
        Effect.sync(() => {
          const path = new URL(request.url).pathname;
          if (path === "/api/devices") {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ simulators: [usedSimulator], emulators: [] }),
            );
          }
          return HttpClientResponse.fromWeb(request, new Response("grid down", { status: 500 }));
        }),
      ),
      run: () => Effect.die("Discovery must not run a command"),
      platformAvailable: (platform) => Effect.succeed(platform === "ios"),
    });
    const listed = yield* operations.list;
    expect(listed.devices).toEqual([usedSimulator]);
    expect(listed.incompletePlatforms).toEqual(["ios"]);
    expect(listed.detail).toBe(
      "Could not list all iOS simulators. Recently used simulators remain available.",
    );
  }),
);

it.effect("does not treat an empty hub grid as a complete iOS listing", () =>
  Effect.gen(function* () {
    const operations = makeDeviceHubOperations({
      hostId: LOCAL_DEVICE_HOST_ID,
      origin: "http://device.test",
      http: HttpClient.make((request) =>
        Effect.sync(() => {
          const path = new URL(request.url).pathname;
          if (path === "/api/devices") {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({ simulators: [usedSimulator], emulators: [] }),
            );
          }
          if (path === "/vendor/serve-sim/grid/api") {
            return HttpClientResponse.fromWeb(request, Response.json({ devices: [] }));
          }
          throw new Error(`Unexpected hub path: ${path}`);
        }),
      ),
      run: () => Effect.succeed({ code: 1, stdout: "", stderr: "simctl failed" }),
      platformAvailable: (platform) => Effect.succeed(platform === "ios"),
    });
    const listed = yield* operations.list;
    expect(listed.devices).toEqual([usedSimulator]);
    expect(listed.incompletePlatforms).toEqual(["ios"]);
  }),
);

const iosListingService = (
  http: HttpClient.HttpClient,
  run: DeviceHost.DeviceHostReady["run"] = () =>
    Effect.succeed({ code: 0, stdout: '{"devices":{}}', stderr: "" }),
) =>
  Effect.gen(function* () {
    const ready: DeviceHost.DeviceHostReady = {
      nodePath: process.execPath,
      hub: { origin: "http://device.test" },
      devices: makeDeviceHubOperations({
        hostId: LOCAL_DEVICE_HOST_ID,
        origin: "http://device.test",
        http,
        run,
        platformAvailable: (platform) => Effect.succeed(platform === "ios"),
      }),
      helpers: { serveSimAxSettings: null, serveSimCli: null },
      run,
    };
    const host: DeviceHost.DeviceHost["Service"] = {
      id: LOCAL_DEVICE_HOST_ID,
      label: "This machine",
      summary: Effect.succeed({
        id: LOCAL_DEVICE_HOST_ID,
        kind: "local",
        label: "This machine",
        platforms: [{ platform: "ios", available: true }],
        hubInstalled: true,
        agentDeviceInstalled: false,
      }),
      platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
      ensureReady: () => Effect.succeed(ready),
      ensureAgentReady: () => Effect.die("Agent access is not used in this test"),
      current: Effect.succeed(ready),
      stopAgent: Effect.void,
      stop: Effect.void,
    };
    const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]])).pipe(
      Effect.provide(NodeCrypto.layer),
    );
    yield* service.configure({ enabled: true });
    return service;
  });

const iosHub = (devices: () => { simulators: unknown[]; grid: unknown[] | Response }) =>
  HttpClient.make((request) =>
    Effect.sync(() => {
      const path = new URL(request.url).pathname;
      const listed = devices();
      if (path === "/api/devices") {
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ simulators: listed.simulators, emulators: [] }),
        );
      }
      if (path === "/vendor/serve-sim/grid/api") {
        return HttpClientResponse.fromWeb(
          request,
          listed.grid instanceof Response ? listed.grid : Response.json({ devices: listed.grid }),
        );
      }
      if (path === "/vendor/serve-sim/grid/api/start") {
        return HttpClientResponse.fromWeb(request, Response.json({ ok: true }));
      }
      throw new Error(`Unexpected hub path: ${path}`);
    }),
  );

it.effect(
  "keeps never-booted simulators after a failed grid listing and reports a listing failure",
  () =>
    Effect.gen(function* () {
      let gridOk = true;
      const service = yield* iosListingService(
        iosHub(() => ({
          simulators: [],
          grid: gridOk
            ? [{ device: "fresh", name: "Fresh iPhone", runtime: "iOS-27-0", state: "Shutdown" }]
            : new Response("grid down", { status: 500 }),
        })),
      );
      expect((yield* service.list).devices.map((device) => device.id)).toEqual(["fresh"]);
      gridOk = false;
      const failed = yield* service.list;
      expect(failed.devices.map((device) => device.id)).toEqual(["fresh"]);
      expect(failed.hostStatuses.local).toMatchObject({
        status: "ready",
        incompletePlatforms: ["ios"],
      });
      expect(
        yield* service.locateDevice({ deviceId: DeviceId.make("missing") }).pipe(Effect.flip),
      ).toMatchObject({ _tag: "DeviceListFailedError", hosts: [{ id: LOCAL_DEVICE_HOST_ID }] });
      expect(
        yield* service
          .open({
            threadId: ThreadId.make("missing-sim"),
            deviceId: DeviceId.make("missing"),
            platform: "ios",
          })
          .pipe(Effect.flip),
      ).toMatchObject({ _tag: "DeviceOperationError", operation: "list" });
    }).pipe(Effect.provide(ServerSettings.layerTest({ enableDeviceSupport: true }))),
);

it.effect("keeps hub iOS devices when the first grid listing fails", () =>
  Effect.gen(function* () {
    const service = yield* iosListingService(
      iosHub(() => ({
        simulators: [usedSimulator],
        grid: new Response("grid down", { status: 500 }),
      })),
    );
    const listed = yield* service.list;
    expect(listed.devices.map((device) => device.id)).toEqual(["used"]);
    expect(listed.hostStatuses.local).toMatchObject({
      status: "ready",
      incompletePlatforms: ["ios"],
    });
    yield* service.open({
      threadId: ThreadId.make("used-sim"),
      deviceId: DeviceId.make("used"),
      platform: "ios",
    });
    expect((yield* service.state).sessions.map((session) => session.deviceId)).toEqual(["used"]);
  }).pipe(Effect.provide(ServerSettings.layerTest({ enableDeviceSupport: true }))),
);

it.effect("keeps cached never-booted simulators when the hub grid returns an empty list", () =>
  Effect.gen(function* () {
    let grid: unknown[] = [
      { device: "fresh", name: "Fresh iPhone", runtime: "iOS-27-0", state: "Shutdown" },
    ];
    const service = yield* iosListingService(
      iosHub(() => ({ simulators: [], grid })),
      () => Effect.succeed({ code: 1, stdout: "", stderr: "simctl failed" }),
    );
    expect((yield* service.list).devices.map((device) => device.id)).toEqual(["fresh"]);
    grid = [];
    const failed = yield* service.list;
    expect(failed.devices.map((device) => device.id)).toEqual(["fresh"]);
    expect(failed.hostStatuses.local).toMatchObject({
      status: "ready",
      incompletePlatforms: ["ios"],
    });
    expect(
      yield* service.locateDevice({ deviceId: DeviceId.make("missing") }).pipe(Effect.flip),
    ).toMatchObject({ _tag: "DeviceListFailedError", hosts: [{ id: LOCAL_DEVICE_HOST_ID }] });
  }).pipe(Effect.provide(ServerSettings.layerTest({ enableDeviceSupport: true }))),
);

const fixture = Effect.fn("fixture")(function* (
  onBoot: Effect.Effect<void> = Effect.void,
  bootError?:
    | string
    | { error?: string; serial?: string; errors?: Array<{ message: string; error?: string }> },
  failListAfterShutdown = false,
  runtimeFailure?:
    | NodeRuntimeUnavailableError
    | DeviceHost.DeviceHostError
    | DeviceHost.AgentDeviceStartError,
  inspectError = false,
  installTool?: Parameters<typeof DeviceService.makeWithHosts>[3],
  options: {
    readonly endsDevices?: boolean;
    readonly routesStreams?: boolean;
    readonly onClose?: Effect.Effect<"ok" | "missing" | "reject" | "http_error" | "malformed">;
    readonly onPlatformAvailability?: Effect.Effect<void>;
  } = {},
) {
  const settings = yield* ServerSettings.ServerSettingsService.pipe(
    Effect.provide(ServerSettings.layerTest()),
  );
  const starts: string[] = [];
  const agentStarts: string[] = [];
  const agentStops: string[] = [];
  const requests: string[] = [];
  const closedSessions: unknown[] = [];
  const devices: Array<Omit<DeviceSummary, "hostId">> = [];
  const discoveryErrors = yield* Ref.make<Array<{ message: string; error?: string }>>([]);
  const androidAvailable = yield* Ref.make(true);
  const iosAvailable = yield* Ref.make(true);
  const encoderResult = yield* Ref.make({ code: 0, stdout: " V....D libx264", stderr: "" });
  const screenshotBody = yield* Ref.make(minimalPng);
  const listing = {
    hangs: false,
    requested: yield* Deferred.make<void>(),
    afterNextResult: undefined as Effect.Effect<void> | undefined,
  };
  let booted = false;
  let shutDown = false;
  const connection = {
    online: true,
    kind: "local" as "local" | "ssh",
    failShutdown: false,
    shutdownDelay: undefined as Duration.Input | undefined,
    adbDevices: undefined as { code: number; stdout: string; stderr: string } | undefined,
  };
  const shutdownRequested = yield* Deferred.make<void>();
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      requests.push(request.url);
      if (request.url === "http://agent.test/rpc") {
        if (request.body._tag !== "Uint8Array") throw new Error("Missing close body");
        const body = decodeJson(new TextDecoder().decode(request.body.body));
        closedSessions.push(body);
        expect(request.headers.authorization).toBe("Bearer test");
        const outcome = yield* options.onClose ?? Effect.succeed("ok");
        return HttpClientResponse.fromWeb(
          request,
          outcome === "missing"
            ? Response.json(
                {
                  error: {
                    code: -32000,
                    message: "No active session",
                    data: { code: "SESSION_NOT_FOUND" },
                  },
                },
                { status: 404 },
              )
            : outcome === "http_error"
              ? new Response("Offline", { status: 503 })
              : outcome === "malformed"
                ? new Response("not JSON")
                : Response.json(
                    outcome === "ok"
                      ? { result: { ok: true } }
                      : { error: { code: -32000, message: "offline" } },
                  ),
        );
      }
      if (request.url.includes("/api/screenshot")) {
        return HttpClientResponse.fromWeb(request, new Response(yield* Ref.get(screenshotBody)));
      }
      if (request.url.endsWith("/shutdown")) {
        yield* Deferred.succeed(shutdownRequested, undefined);
        if (connection.shutdownDelay !== undefined) yield* Effect.sleep(connection.shutdownDelay);
        if (connection.failShutdown)
          return HttpClientResponse.fromWeb(request, Response.json({ ok: false }));
        shutDown = true;
        booted = false;
        return HttpClientResponse.fromWeb(request, Response.json({ ok: true }));
      }
      if (shutDown && failListAfterShutdown) {
        return HttpClientResponse.fromWeb(request, new Response("Discovery busy", { status: 503 }));
      }
      if (request.url.endsWith("/boot")) {
        yield* onBoot;
        booted = true;
        return HttpClientResponse.fromWeb(
          request,
          Response.json(
            bootError
              ? { ok: false, ...(typeof bootError === "string" ? { error: bootError } : bootError) }
              : { ok: true, serial: "emulator-5554" },
          ),
        );
      }
      if (request.url.endsWith("/grid/api/start")) {
        return devices.some((device) => device.platform === "ios")
          ? HttpClientResponse.fromWeb(request, Response.json({ ok: true }))
          : HttpClientResponse.fromWeb(request, Response.json({ ok: false }, { status: 500 }));
      }
      if (new URL(request.url).pathname === "/vendor/serve-sim/grid/api") {
        return HttpClientResponse.fromWeb(
          request,
          Response.json({
            devices: devices
              .filter((device) => device.platform === "ios")
              .map((device) => ({
                device: device.id,
                name: device.name,
                runtime: device.version.startsWith("iOS ")
                  ? device.version.replace("iOS ", "iOS-").replaceAll(".", "-")
                  : "iOS-26-0",
                state: device.booted ? "Booted" : "Shutdown",
              })),
          }),
        );
      }
      if (request.url.includes("/vendor/serve-emu/health")) {
        return HttpClientResponse.fromWeb(
          request,
          Response.json({ ok: true, status: "streaming" }),
        );
      }
      if (listing.hangs) {
        return yield* Deferred.succeed(listing.requested, undefined).pipe(
          Effect.andThen(Effect.never),
        );
      }
      return HttpClientResponse.fromWeb(
        request,
        Response.json({
          errors: yield* Ref.get(discoveryErrors),
          simulators: devices.filter((device) => device.platform === "ios"),
          emulators: [
            ...devices.filter((device) => device.platform === "android"),
            ...(booted
              ? [
                  {
                    id: "emulator-5554",
                    name: "Pixel_API_35",
                    platform: "android",
                    version: "Android 15",
                    booted: true,
                    physical: false,
                  },
                ]
              : []),
          ],
        }),
      );
    }),
  );
  const run = (command: string, args: ReadonlyArray<string>) =>
    command === "emulator"
      ? Effect.succeed({ code: 0, stdout: "Pixel_API_35\n", stderr: "" })
      : command === "adb" && args.join(" ") === "devices"
        ? Effect.sync(
            () =>
              connection.adbDevices ?? {
                code: 0,
                stdout: `List of devices attached\n${booted ? "emulator-5554\tdevice\n" : ""}`,
                stderr: "",
              },
          )
        : command === "adb" && args.includes("sys.boot_completed")
          ? Effect.succeed({ code: 0, stdout: "1\n", stderr: "" })
          : command === "xcrun" && args[0] === "simctl" && args[1] === "list"
            ? Effect.sync(() => ({
                code: 0,
                stdout: JSON.stringify({
                  devices: {
                    "com.apple.CoreSimulator.SimRuntime.iOS-26-0": devices
                      .filter((device) => device.platform === "ios")
                      .map((device) => ({
                        udid: device.id,
                        name: device.name,
                        state: device.booted ? "Booted" : "Shutdown",
                        isAvailable: true,
                      })),
                  },
                }),
                stderr: "",
              }))
            : Ref.get(encoderResult);
  const hubDevices = makeDeviceHubOperations({
    hostId: LOCAL_DEVICE_HOST_ID,
    origin: "http://device.test",
    http,
    run,
    platformAvailable: (platform) => Ref.get(platform === "ios" ? iosAvailable : androidAvailable),
  });
  const ready: DeviceHost.DeviceHostReady = {
    nodePath: process.execPath,
    hub: { origin: "http://device.test" },
    devices: {
      ...hubDevices,
      list: hubDevices.list.pipe(
        Effect.tap(() => {
          const afterResult = listing.afterNextResult;
          listing.afterNextResult = undefined;
          return afterResult ?? Effect.void;
        }),
      ),
      ...(options.endsDevices ? { endsDevices: true } : {}),
    },
    helpers: { serveSimAxSettings: null, serveSimCli: null },
    run,
    ...(options.routesStreams ? { upstream: () => Effect.succeed(null) } : {}),
  };
  const host: DeviceHost.DeviceHost["Service"] = {
    ...(inspectError
      ? {
          inspect: Effect.fail(
            new DeviceHost.DeviceHostError({
              hostId: LOCAL_DEVICE_HOST_ID,
              step: "probe",
              cause: new Error("offline"),
            }),
          ),
        }
      : {}),
    id: LOCAL_DEVICE_HOST_ID,
    label: "This machine",
    summary: Effect.sync(() => ({
      id: LOCAL_DEVICE_HOST_ID,
      kind: connection.kind,
      label: "Test server",
      platforms: [
        { platform: "android", available: true },
        { platform: "ios", available: true },
      ],
      hubInstalled: true,
      agentDeviceInstalled: false,
    })),
    platformAvailability: (platform) =>
      (options.onPlatformAvailability ?? Effect.void).pipe(
        Effect.as({ platform, available: true }),
      ),
    ensureReady: (onPhase) =>
      Effect.gen(function* () {
        if (runtimeFailure && runtimeFailure._tag !== "AgentDeviceStartError")
          return yield* runtimeFailure;
        starts.push("start");
        yield* onPhase("installing", "Updating device hub from 0.9.0 to 0.10.1…");
        return ready;
      }),
    ensureAgentReady: (onPhase) =>
      Effect.gen(function* () {
        if (runtimeFailure) return yield* runtimeFailure;
        agentStarts.push("start");
        yield* onPhase("starting");
        return {
          ...ready,
          agentDevice: { baseUrl: "http://agent.test", token: "test", entryPath: "/agent" },
        };
      }),
    current: Effect.sync(() =>
      connection.online
        ? {
            ...ready,
            ...(agentStarts.length > agentStops.length
              ? {
                  releaseAgentSession: releaseAgentDeviceSession(http, {
                    baseUrl: "http://agent.test",
                    token: "test",
                  }),
                }
              : {}),
          }
        : null,
    ),
    stopAgent: Effect.sync(() => {
      agentStops.push("stop");
    }),
    stop: Effect.sync(() => {
      starts.push("stop");
    }),
  };
  const service = yield* DeviceService.makeWithHosts(
    new Map([[host.id, host]]),
    undefined,
    () => Effect.succeed("/host.json"),
    installTool,
  ).pipe(
    Effect.provide(NodeCrypto.layer),
    Effect.provideService(DeviceHost.DeviceHost, host),
    Effect.provideService(ServerSettings.ServerSettingsService, settings),
  );
  // The host ending a device on its own, as Expo does at a session's limits.
  const endDevice = () => {
    booted = false;
  };
  return {
    service,
    host,
    starts,
    agentStarts,
    agentStops,
    requests,
    settings,
    closedSessions,
    connection,
    devices,
    encoderResult,
    screenshotBody,
    discoveryErrors,
    androidAvailable,
    iosAvailable,
    listing,
    endDevice,
    shutdownRequested,
  };
});

describe("device setup consent", () => {
  it.effect("stops helpers started before the settings notification arrives", () =>
    Effect.gen(function* () {
      const { service, settings, starts, agentStops } = yield* fixture();
      yield* settings.updateSettings({ enableDeviceSupport: true });
      yield* service.readiness();
      yield* service.configure({ enabled: false });
      expect(starts).toEqual(["start", "stop"]);

      yield* service.configure({ enabled: true });
      yield* settings.updateSettings({ enableAgentDeviceAccess: true });
      expect(yield* service.agentReadinessIfSupported()).not.toBeNull();
      yield* service.configure({ agentAccessEnabled: false });
      expect(agentStops).toEqual(["stop"]);
    }),
  );

  it.effect("applies direct settings changes to the running service", () =>
    Effect.gen(function* () {
      const { service, settings, starts, agentStops } = yield* fixture();
      yield* settings.updateSettings({
        enableDeviceSupport: true,
        enableAgentDeviceAccess: true,
        deviceOnboardingCompleted: true,
      });
      const enabled = yield* service.list;
      expect(enabled.agentAccessEnabled).toBe(true);
      expect(enabled.onboardingCompleted).toBe(true);
      yield* settings.updateSettings({ enableAgentDeviceAccess: false });
      expect((yield* service.list).agentAccessEnabled).toBe(false);
      expect(agentStops).toEqual(["stop"]);
      yield* settings.updateSettings({ enableDeviceSupport: false });
      expect(yield* service.list).toMatchObject({
        hostStatus: "disabled",
        devices: [],
        sessions: [],
      });
      expect(starts.at(-1)).toBe("stop");
    }),
  );
  it.effect("listing and provider startup do not start helpers before consent", () =>
    Effect.gen(function* () {
      const { service, starts, requests } = yield* fixture();
      expect((yield* service.list).hostStatus).toBe("disabled");
      expect(yield* service.readinessIfSupported()).toBeNull();
      const readiness = yield* service.readiness().pipe(Effect.result);
      expect(readiness._tag).toBe("Failure");
      expect(starts).toEqual([]);
      expect(requests).toEqual([]);
    }),
  );

  it.effect(
    "explicit setup discovers never-booted AVDs; disabling stops helpers and blocks agents",
    () =>
      Effect.gen(function* () {
        const { service, starts, settings } = yield* fixture();
        const state = yield* service.configure({ enabled: true });
        expect((yield* settings.getSettings).enableDeviceSupport).toBe(true);
        expect(state.devices.map((device) => [device.id, device.booted])).toEqual([
          ["Pixel_API_35", false],
        ]);
        expect(starts).toEqual(["start"]);
        const disabled = yield* service.configure({ enabled: false });
        expect(disabled.hostStatus).toBe("disabled");
        expect(disabled.devices).toEqual([]);
        expect((yield* settings.getSettings).enableDeviceSupport).toBe(false);
        expect(yield* service.readinessIfSupported()).toBeNull();
        expect(starts).toEqual(["start", "stop"]);
      }),
  );

  it.effect("boots a stopped Android AVD and uses its emulator serial without duplicating it", () =>
    Effect.gen(function* () {
      const { service, listing, requests } = yield* fixture();
      yield* service.configure({ enabled: true });
      const oldListingReady = yield* Deferred.make<void>();
      const releaseOldListing = yield* Deferred.make<void>();
      listing.afterNextResult = Deferred.succeed(oldListingReady, undefined).pipe(
        Effect.andThen(Deferred.await(releaseOldListing)),
      );
      const oldList = yield* Effect.forkChild(service.list);
      yield* Deferred.await(oldListingReady);
      const session = yield* service.open({
        threadId: ThreadId.make("thread-1"),
        deviceId: "Pixel_API_35",
        platform: "android",
      });
      expect(session.deviceId).toBe("emulator-5554");
      expect(requests.filter((url) => url.endsWith("/boot"))).toHaveLength(1);
      yield* Deferred.succeed(releaseOldListing, undefined);
      yield* Fiber.join(oldList);
      const state = yield* service.state;
      expect(state.devices.map((device) => device.id)).toEqual(["emulator-5554"]);
      expect(state.bootingDevices).toEqual([]);
    }),
  );

  it.effect("opens a listed simulator without listing again and names one that is gone", () =>
    Effect.gen(function* () {
      const { service, devices, listing, requests } = yield* fixture();
      const simulator = {
        id: DeviceId.make("iphone"),
        name: "iPhone",
        platform: "ios",
        version: "iOS 26",
        booted: false,
        physical: false,
      } as const;
      devices.push(simulator);
      yield* service.configure({ enabled: true });
      const oldListingReady = yield* Deferred.make<void>();
      const releaseOldListing = yield* Deferred.make<void>();
      listing.afterNextResult = Deferred.succeed(oldListingReady, undefined).pipe(
        Effect.andThen(Deferred.await(releaseOldListing)),
      );
      const oldList = yield* Effect.forkChild(service.list);
      yield* Deferred.await(oldListingReady);
      requests.length = 0;
      const open = service.open({
        threadId: ThreadId.make("listed-simulator"),
        deviceId: simulator.id,
        platform: "ios",
      });
      yield* open;
      expect(requests.map((url) => new URL(url).pathname)).toEqual([
        "/api/devices/boot",
        "/vendor/serve-sim/grid/api/start",
      ]);
      // The listing under way saw the simulator off.
      yield* Deferred.succeed(releaseOldListing, undefined);
      yield* Fiber.join(oldList);
      expect(
        (yield* service.state).devices.find((device) => device.id === simulator.id)?.booted,
      ).toBe(true);

      devices.length = 0;
      expect((yield* open.pipe(Effect.flip))._tag).toBe("DeviceNotFoundError");
    }),
  );

  it.effect("blocks only emulator video until ffmpeg is usable, then allows retry", () =>
    Effect.gen(function* () {
      const { service, requests, devices, encoderResult } = yield* fixture();
      devices.push(
        {
          id: DeviceId.make("physical-android"),
          name: "Pixel",
          platform: "android",
          version: "Android 15",
          booted: true,
          physical: true,
        },
        {
          id: DeviceId.make("ios-simulator"),
          name: "iPhone",
          platform: "ios",
          version: "iOS 18",
          booted: true,
          physical: false,
        },
      );
      yield* Ref.set(encoderResult, { code: 127, stdout: "", stderr: "spawn ffmpeg ENOENT" });
      const state = yield* service.configure({ enabled: true });
      expect(state.devices.map((device) => device.id)).toEqual([
        "ios-simulator",
        "physical-android",
        "Pixel_API_35",
      ]);
      const threadId = ThreadId.make("emulator-video-readiness");
      const physical = yield* service.open({
        threadId,
        deviceId: "physical-android",
        platform: "android",
      });
      const ios = yield* service.open({ threadId, deviceId: "ios-simulator", platform: "ios" });
      expect(physical.deviceId).toBe("physical-android");
      expect(ios.deviceId).toBe("ios-simulator");

      const openEmulator = service.open({
        threadId,
        deviceId: "Pixel_API_35",
        platform: "android",
      });
      const missing = yield* openEmulator.pipe(Effect.flip);
      expect(missing.message).toMatch(/ffmpeg/i);
      expect(missing.message).toMatch(/emulator/i);
      expect(requests.filter((url) => url.endsWith("/boot"))).toEqual([]);
      expect((yield* service.state).sessions).toEqual([physical, ios]);
      expect((yield* service.state).bootingDevices ?? []).toEqual([]);

      yield* Ref.set(encoderResult, { code: 1, stdout: "", stderr: "cannot execute ffmpeg" });
      expect((yield* openEmulator.pipe(Effect.flip)).message).toMatch(/ffmpeg/i);
      yield* Ref.set(encoderResult, {
        code: 0,
        stdout: " V....D libx264rgb   libx264 H.264 / AVC RGB (codec h264)",
        stderr: "",
      });
      expect((yield* openEmulator.pipe(Effect.flip)).message).toMatch(/libx264/i);
      expect(requests.filter((url) => url.endsWith("/boot"))).toEqual([]);
      expect((yield* service.state).sessions).toEqual([physical, ios]);

      devices.push({
        id: DeviceId.make("emulator-5556"),
        name: "Already_booted",
        platform: "android",
        version: "Android 15",
        booted: true,
        physical: false,
      });
      expect(
        (yield* service
          .open({ threadId, deviceId: "emulator-5556", platform: "android" })
          .pipe(Effect.flip)).message,
      ).toMatch(/libx264/i);

      yield* Ref.set(encoderResult, { code: 0, stdout: " V....D libx264", stderr: "" });
      const emulator = yield* openEmulator;
      expect(emulator.deviceId).toBe("emulator-5554");
      expect(requests.filter((url) => url.endsWith("/boot"))).toHaveLength(1);
    }),
  );

  it.effect("installs agent support only after the separate agent permission", () =>
    Effect.gen(function* () {
      const { service, agentStarts, agentStops, settings } = yield* fixture();
      yield* service.configure({ enabled: true });
      expect(agentStarts).toEqual([]);
      expect(yield* service.agentReadinessIfSupported()).toBeNull();

      yield* service.configure({ agentAccessEnabled: true });
      expect(agentStarts).toEqual(["start"]);
      expect((yield* settings.getSettings).enableAgentDeviceAccess).toBe(true);
      expect((yield* service.state).agentAccessEnabled).toBe(true);

      yield* service.configure({ agentAccessEnabled: false, onboardingCompleted: true });
      expect(agentStops).toEqual(["stop"]);
      expect((yield* service.state).onboardingCompleted).toBe(true);
      expect((yield* settings.getSettings).deviceOnboardingCompleted).toBe(true);
    }),
  );
});

const layerSecretResolver = Layer.succeed(SecretResolver.SecretResolver, {
  label: (provider) => Effect.succeed(provider),
  read: (references) => Effect.succeed(references.map(() => undefined)),
  invalidate: () => Effect.void,
});

it.effect.each([
  {
    case: "keeps it on a host that can miss a device for one listing",
    endsDevices: false,
    kept: 1,
  },
])("when a host stops listing a session's device, $case", ({ endsDevices, kept }) =>
  Effect.gen(function* () {
    const { service, endDevice } = yield* fixture(
      Effect.void,
      undefined,
      false,
      undefined,
      false,
      undefined,
      { endsDevices },
    );
    yield* service.configure({ enabled: true });
    const threadId = ThreadId.make("ended-by-host");
    yield* service.open({ threadId, deviceId: "Pixel_API_35", platform: "android" });
    expect((yield* service.state).sessions.map((session) => session.deviceId)).toEqual([
      "emulator-5554",
    ]);
    endDevice();
    yield* service.list;
    expect((yield* service.state).sessions).toHaveLength(kept);
  }),
);

describe("device discovery after server restart", () => {
  it.effect("captures an explicit device before any client lists devices", () =>
    Effect.gen(function* () {
      const { service, settings, requests } = yield* fixture();
      yield* settings.updateSettings({ enableDeviceSupport: true });
      expect((yield* service.state).devices).toEqual([]);
      const capture = yield* service.screenshot({ deviceId: DeviceId.make("Pixel_API_35") });
      expect(capture.device.id).toBe("Pixel_API_35");
      expect(capture.png).toEqual(minimalPng);
      expect(requests.some((url) => url.endsWith("/api/devices"))).toBe(true);
    }),
  );
});

// The hub reports `error` as a util.inspect of Node's exec error.
const simctlMessage = "[apple-utils] Failed to run `xcrun simctl list devices --json`:";

it.effect(
  "keeps the last simulators while simctl cannot list them, and drops them once it can",
  () =>
    Effect.gen(function* () {
      const { service, devices, discoveryErrors } = yield* fixture();
      const simulator = {
        id: DeviceId.make("iphone"),
        name: "iPhone",
        platform: "ios",
        version: "iOS 26",
        booted: true,
        physical: false,
      } as const;
      devices.push(simulator, { ...simulator, id: DeviceId.make("pixel"), platform: "android" });
      yield* service.configure({ enabled: true, agentAccessEnabled: true });
      yield* service.agentReadinessIfSupported();
      devices.length = 0;
      yield* Ref.set(discoveryErrors, [{ message: simctlMessage }]);
      const failed = yield* service.list;
      expect(failed.devices.map((device) => device.id)).toEqual(["iphone", "Pixel_API_35"]);
      expect(failed.hostStatuses.local).toEqual({
        status: "ready",
        detail: simctlMessage,
        incompletePlatforms: ["ios"],
      });
      yield* service.agentReadinessIfSupported();
      expect((yield* service.state).hostStatuses.local).toEqual(failed.hostStatuses.local);
      yield* Ref.set(discoveryErrors, []);
      const recovered = yield* service.list;
      expect(recovered.devices.map((device) => device.id)).toEqual(["Pixel_API_35"]);
      expect(recovered.hostStatuses.local).toEqual({ status: "ready" });
    }),
);

it.effect.each([
  {
    ios: true,
    android: true,
    incompletePlatforms: ["ios", "android"],
    kept: ["iphone", "Pixel_API_35"],
  },
] as const)(
  "keeps the devices of listable platforms when the hub does not answer within 40 seconds (iOS: $ios, Android SDK: $android)",
  ({ ios, android, incompletePlatforms, kept }) =>
    Effect.gen(function* () {
      const { service, devices, listing, androidAvailable, iosAvailable } = yield* fixture();
      yield* Ref.set(androidAvailable, android);
      yield* Ref.set(iosAvailable, ios);
      devices.push({
        id: DeviceId.make("iphone"),
        name: "iPhone",
        platform: "ios",
        version: "iOS 26",
        booted: true,
        physical: false,
      });
      yield* service.configure({ enabled: true });
      listing.hangs = true;
      const listed = yield* service.list.pipe(Effect.forkScoped);
      yield* Deferred.await(listing.requested);
      yield* TestClock.adjust("40 seconds");
      const timedOut = yield* Fiber.join(listed);
      expect(timedOut.devices.map((device) => device.id)).toEqual(kept);
      expect(timedOut.hostStatuses.local).toEqual({
        status: "ready",
        detail: "The device hub did not answer within 40 seconds.",
        incompletePlatforms,
      });
      expect(
        yield* service.locateDevice({ deviceId: DeviceId.make("emulator-5562") }).pipe(Effect.flip),
      ).toMatchObject({ _tag: "DeviceListFailedError", hosts: [{ id: LOCAL_DEVICE_HOST_ID }] });
    }),
);

it.effect.each([
  {
    diagnostic:
      "The emulator process exited with code 1.\nTry manually: emulator -avd Pixel_API_35",
    reason: "launch_failed",
    message: "could not start",
  },
] as const)("normalizes boot failure: $reason", ({ diagnostic, message }) =>
  Effect.gen(function* () {
    const { service } = yield* fixture(Effect.void, diagnostic);
    yield* service.configure({ enabled: true });
    const error = yield* service
      .open({
        threadId: ThreadId.make("boot-failure"),
        deviceId: "Pixel_API_35",
        platform: "android",
      })
      .pipe(Effect.flip);
    expect(error._tag).toBe("DeviceBootError");
    expect(error.message).toContain(message);
    expect(error.message).toContain(diagnostic);
    expect((yield* service.state).bootingDevices).toEqual([]);
  }),
);

it.effect("stops the emulator its failed boot left running", () =>
  Effect.gen(function* () {
    // The hub reports this when its wait for adb fails while the emulator it spawned keeps running.
    const { service, requests } = yield* fixture(Effect.void, {
      error: "Failed while waiting for Pixel_API_35 to come online",
      serial: "emulator-5554",
      errors: [{ message: "[android-utils] Failed to run `avdmanager list avd`:" }],
    });
    yield* service.configure({ enabled: true });
    const error = yield* service
      .open({
        threadId: ThreadId.make("boot-left-running"),
        deviceId: "Pixel_API_35",
        platform: "android",
      })
      .pipe(Effect.flip);
    expect(error._tag).toBe("DeviceBootError");
    expect(requests.some((url) => url.endsWith("/shutdown"))).toBe(true);
  }),
);

it.effect.each(["shutdown", "close"] as const)(
  "%s releases iOS capture and the session's launcher so reopening uses a fresh session",
  (operation) =>
    Effect.gen(function* () {
      const deviceId = DeviceId.make("11111111-1111-1111-1111-111111111111");
      const threadId = ThreadId.make("capture-recovery");
      let booted = true;
      let capture: number | null = null;
      let generation = 0;
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          const path = new URL(request.url).pathname;
          if (path === "/api/devices") {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                emulators: [],
                simulators: [
                  {
                    id: deviceId,
                    name: "iPhone",
                    platform: "ios",
                    version: "26",
                    physical: false,
                    booted,
                  },
                ],
              }),
            );
          }
          if (path === "/vendor/serve-sim/grid/api") {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                devices: [
                  {
                    device: deviceId,
                    name: "iPhone",
                    runtime: "iOS-26-0",
                    state: booted ? "Booted" : "Shutdown",
                  },
                ],
              }),
            );
          } else if (path === "/vendor/serve-sim/grid/api/start") capture ??= ++generation;
          else if (path === "/vendor/serve-sim/grid/api/shutdown") {
            if (request.body._tag !== "Uint8Array") throw new Error("Missing shutdown body");
            expect(decodeJson(new TextDecoder().decode(request.body.body))).toEqual({
              udid: deviceId,
            });
            capture = null;
            booted = false;
          } else if (path === "/api/devices/shutdown") {
            // This route powers off without releasing serve-sim's cached capture.
            booted = false;
          } else if (path === "/api/devices/boot") booted = true;
          else throw new Error(`Unexpected hub path: ${path}`);
          return HttpClientResponse.fromWeb(request, Response.json({ ok: true, id: deviceId }));
        }),
      );
      const run = () => Effect.succeed({ code: 0, stdout: "", stderr: "" });
      const ready: DeviceHost.DeviceHostReady = {
        nodePath: process.execPath,
        hub: { origin: "http://device.test" },
        devices: makeDeviceHubOperations({
          hostId: LOCAL_DEVICE_HOST_ID,
          origin: "http://device.test",
          http,
          run,
          platformAvailable: () => Effect.succeed(true),
        }),
        helpers: { serveSimAxSettings: null, serveSimCli: null },
        run,
      };
      const host: DeviceHost.DeviceHost["Service"] = {
        id: LOCAL_DEVICE_HOST_ID,
        label: "This machine",
        summary: Effect.succeed({
          id: LOCAL_DEVICE_HOST_ID,
          kind: "local",
          label: "Simulator host",
          platforms: [{ platform: "ios", available: true }],
          hubInstalled: true,
          agentDeviceInstalled: false,
        }),
        platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
        ensureReady: () => Effect.succeed(ready),
        ensureAgentReady: () => Effect.die("Agent access is not used in this test"),
        current: Effect.succeed(ready),
        stopAgent: Effect.void,
        stop: Effect.void,
      };
      const launchers = new Set(["t3-from-a-previous-run"]);
      const released: Array<[string, boolean]> = [];
      // Whether the device was still on when each session was released.
      const releasedWhileBooted: Array<boolean> = [];
      let pauseBind: { entered: Deferred.Deferred<void>; proceed: Deferred.Deferred<void> } | null =
        null;
      const service = yield* DeviceService.makeWithHosts(
        new Map([[host.id, host]]),
        undefined,
        undefined,
        undefined,
        {
          bind: ({ session }) =>
            Effect.gen(function* () {
              if (pauseBind) {
                yield* Deferred.succeed(pauseBind.entered, undefined);
                yield* Deferred.await(pauseBind.proceed);
              }
              launchers.add(session);
              return session;
            }),
          prune: (live) =>
            Effect.sync(() => {
              for (const session of launchers) if (!live.has(session)) launchers.delete(session);
            }),
          // Records whether the launcher still existed, since its close runs through it.
          release: (launcher) =>
            Effect.sync(() => {
              released.push([launcher, launchers.has(launcher)]);
              releasedWhileBooted.push(booted);
            }),
        },
      ).pipe(Effect.provide(NodeCrypto.layer));
      expect(launchers).toEqual(new Set());
      const input = { threadId, deviceId, platform: "ios" as const };
      const other = { ...input, threadId: ThreadId.make("capture-recovery-other") };
      const target = (thread: ThreadId) => ({
        threadId: thread,
        hostId: LOCAL_DEVICE_HOST_ID,
        deviceId,
      });
      const bind = Effect.fnUntraced(function* (open: typeof input) {
        yield* service.open(open);
        yield* service.agentLauncher({ ...target(open.threadId), targetArgs: [] });
        return yield* agentDeviceSession(open.threadId, LOCAL_DEVICE_HOST_ID, deviceId);
      }, Effect.provide(NodeCrypto.layer));
      const session = yield* bind(input);
      // A thread that only has the device in its panel has no agent-device session to claim it.
      yield* service.open(other);
      expect(yield* service.agentClaims(target(threadId))).toEqual([]);
      yield* bind(other);
      expect((yield* service.agentClaims(target(threadId))).map((claim) => claim.threadId)).toEqual(
        [other.threadId],
      );
      expect(capture).toBe(1);
      expect(launchers.size).toBe(2);
      if (operation === "shutdown") yield* service.shutdown(input);
      else yield* service.close({ threadId, deviceId, shutdown: true });
      expect(capture).toBeNull();
      expect((yield* service.state).sessions).toEqual([]);
      expect(launchers).toEqual(new Set());
      // Retiring a session ends its agent-device session too, which releases the device claim.
      // Powering the device off retires the other thread's session on it as well.
      const firstOther = yield* agentDeviceSession(
        other.threadId,
        LOCAL_DEVICE_HOST_ID,
        deviceId,
      ).pipe(Effect.provide(NodeCrypto.layer));
      expect(new Set(released.map(([launcher]) => launcher))).toEqual(
        new Set([session, firstOther]),
      );
      expect(released.every(([, existed]) => existed)).toBe(true);
      // agent-device can close the session's app only while the device is on.
      expect(releasedWhileBooted).toEqual([true, true]);
      // A device_open that was still preparing when the close landed.
      expect(yield* service.agentLauncher({ ...target(threadId), targetArgs: [] })).toEqual(
        Option.none(),
      );
      expect(launchers).toEqual(new Set());
      expect(yield* bind(input)).toBe(session);
      // Reopening the same device ends nothing.
      expect(released).toHaveLength(2);
      expect(capture).toBe(2);
      expect((yield* service.state).sessions).toHaveLength(1);
      const otherSession = yield* bind(other);
      yield* service.close({ threadId: other.threadId });
      expect(launchers).toEqual(new Set([session]));
      expect(released.slice(2)).toEqual([[otherSession, true]]);
      expect(otherSession).not.toBe(session);
      // A caller interrupted after retirement committed, while a bind holds the launcher lock.
      pauseBind = { entered: yield* Deferred.make<void>(), proceed: yield* Deferred.make<void>() };
      const binding = yield* Effect.forkChild(
        service.agentLauncher({ ...target(threadId), targetArgs: [] }),
      );
      yield* Deferred.await(pauseBind.entered);
      const updates = yield* service.subscribe;
      const retiring = yield* Effect.forkChild(
        operation === "shutdown" ? service.shutdown(input) : service.close({ threadId }),
      );
      expect((yield* PubSub.take(updates)).sessions).toEqual([]);
      yield* service.refreshHosts;
      expect((yield* service.state).sessions).toEqual([]);
      yield* Effect.sync(() => retiring.interruptUnsafe());
      yield* Deferred.succeed(pauseBind.proceed, undefined);
      yield* Fiber.join(binding);
      yield* Fiber.await(retiring);
      expect(launchers).toEqual(new Set());
    }).pipe(Effect.provide(ServerSettings.layerTest({ enableDeviceSupport: true }))),
);

it.effect.each([{ hubReports: "off", outcome: "succeeds" }] as const)(
  "iOS shutdown $outcome when serve-sim rejects it and the hub reports the simulator $hubReports",
  ({ hubReports, outcome }) =>
    Effect.gen(function* () {
      const deviceId = DeviceId.make("22222222-2222-2222-2222-222222222222");
      const paths: string[] = [];
      let listed: "booted" | "off" | "missing" = "booted";
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          const path = new URL(request.url).pathname;
          paths.push(path);
          if (path === "/api/devices") {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                emulators: [],
                simulators:
                  listed === "missing"
                    ? []
                    : [
                        {
                          id: deviceId,
                          name: "iPhone",
                          platform: "ios",
                          version: "26",
                          physical: false,
                          booted: listed === "booted",
                        },
                      ],
                errors: listed === "missing" ? [{ message: "simctl list failed" }] : [],
              }),
            );
          }
          if (path === "/vendor/serve-sim/grid/api") {
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                devices:
                  listed === "missing"
                    ? []
                    : [
                        {
                          device: deviceId,
                          name: "iPhone",
                          runtime: "iOS-26-0",
                          state: listed === "booted" ? "Booted" : "Shutdown",
                        },
                      ],
              }),
            );
          }
          if (path === "/vendor/serve-sim/grid/api/shutdown") {
            // serve-sim runs `simctl shutdown` bare and returns its failure as-is.
            listed = hubReports;
            return HttpClientResponse.fromWeb(
              request,
              Response.json(
                { ok: false, error: "Unable to shutdown device in current state: Shutdown" },
                { status: 500 },
              ),
            );
          }
          throw new Error(`Unexpected hub path: ${path}`);
        }),
      );
      const run = () => Effect.succeed({ code: 0, stdout: "", stderr: "" });
      const ready: DeviceHost.DeviceHostReady = {
        nodePath: process.execPath,
        hub: { origin: "http://device.test" },
        devices: makeDeviceHubOperations({
          hostId: LOCAL_DEVICE_HOST_ID,
          origin: "http://device.test",
          http,
          run,
          platformAvailable: () => Effect.succeed(true),
        }),
        helpers: { serveSimAxSettings: null, serveSimCli: null },
        run,
      };
      const host: DeviceHost.DeviceHost["Service"] = {
        id: LOCAL_DEVICE_HOST_ID,
        label: "This machine",
        summary: Effect.succeed({
          id: LOCAL_DEVICE_HOST_ID,
          kind: "local",
          label: "Simulator host",
          platforms: [{ platform: "ios", available: true }],
          hubInstalled: true,
          agentDeviceInstalled: false,
        }),
        platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
        ensureReady: () => Effect.succeed(ready),
        ensureAgentReady: () => Effect.die("Agent access is not used in this test"),
        current: Effect.succeed(ready),
        stopAgent: Effect.void,
        stop: Effect.void,
      };
      const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]])).pipe(
        Effect.provide(NodeCrypto.layer),
      );
      yield* service.list;
      const exit = yield* Effect.exit(service.shutdown({ deviceId, platform: "ios" }));
      expect(paths.filter((path) => path.endsWith("shutdown"))).toEqual([
        "/vendor/serve-sim/grid/api/shutdown",
      ]);
      if (outcome === "succeeds") {
        expect(Exit.isSuccess(exit)).toBe(true);
        expect(
          (yield* service.state).devices.find((device) => device.id === deviceId)?.booted,
        ).toBe(false);
      } else {
        expect(Exit.isFailure(exit)).toBe(true);
        expect(
          (yield* service.state).devices.find((device) => device.id === deviceId)?.booted,
        ).toBe(true);
      }
    }).pipe(Effect.provide(ServerSettings.layerTest({ enableDeviceSupport: true }))),
);

describe("Android close with shutdown", () => {
  const openEmulator = Effect.fn("openEmulator")(function* () {
    const harness = yield* fixture();
    yield* harness.service.configure({ enabled: true });
    const threadId = ThreadId.make("android-close");
    const session = yield* harness.service.open({
      threadId,
      deviceId: "Pixel_API_35",
      platform: "android",
    });
    expect(session.deviceId).toBe("emulator-5554");
    return { ...harness, threadId };
  });

  it.effect("closes the session on a retry once the emulator has exited", () =>
    Effect.gen(function* () {
      const { service, connection, endDevice, threadId } = yield* openEmulator();
      // The hub's `adb emu kill` fails once the serial is gone, so every attempt is rejected.
      connection.failShutdown = true;
      const first = yield* Effect.exit(service.close({ threadId, shutdown: true }));
      expect(Exit.isFailure(first)).toBe(true);
      expect((yield* service.state).sessions).toHaveLength(1);

      endDevice();
      yield* service.close({ threadId, shutdown: true });
      expect((yield* service.state).sessions).toEqual([]);
    }),
  );
});

it.effect.each([LOCAL_DEVICE_HOST_ID])(
  "retains hub inventory on %s when AVD enumeration fails and recovers on retry",
  (hostId) =>
    Effect.gen(function* () {
      let enumeration = { code: 1, stdout: "private stdout", stderr: "private stderr" };
      const run = () => Effect.sync(() => enumeration);
      const hubDevices = [
        { id: "iphone", name: "iPhone", platform: "ios", physical: false },
        { id: "phone", name: "Pixel", platform: "android", physical: true },
        { id: "emulator-5554", name: "Running_AVD", platform: "android", physical: false },
      ].map((device) => ({ ...device, booted: true, version: "test" }));
      const http = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json(
              new URL(request.url).pathname === "/vendor/serve-sim/grid/api"
                ? {
                    devices: [
                      {
                        device: "iphone",
                        name: "iPhone",
                        runtime: "iOS-26-0",
                        state: "Booted",
                      },
                    ],
                  }
                : { simulators: hubDevices.slice(0, 1), emulators: hubDevices.slice(1) },
            ),
          ),
        ),
      );
      const ready: DeviceHost.DeviceHostReady = {
        nodePath: process.execPath,
        hub: { origin: "http://device.test" },
        devices: makeDeviceHubOperations({
          hostId,
          origin: "http://device.test",
          http,
          run,
          platformAvailable: () => Effect.succeed(true),
        }),
        helpers: { serveSimAxSettings: null, serveSimCli: null },
        run,
      };
      const host: DeviceHost.DeviceHost["Service"] = {
        id: hostId,
        label: "Test device host",
        summary: Effect.succeed({
          id: hostId,
          kind: hostId === LOCAL_DEVICE_HOST_ID ? "local" : "ssh",
          label: "Test device host",
          platforms: [{ platform: "android", available: true }],
          hubInstalled: true,
          agentDeviceInstalled: false,
        }),
        platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
        ensureReady: () => Effect.succeed(ready),
        ensureAgentReady: () => Effect.die("Agent access is not used in this test"),
        current: Effect.succeed(ready),
        stop: Effect.void,
        stopAgent: Effect.void,
      };
      const service = yield* DeviceService.makeWithHosts(new Map([[hostId, host]])).pipe(
        Effect.provide(NodeCrypto.layer),
        Effect.provideService(HttpClient.HttpClient, http),
      );

      const incomplete = yield* service.list;
      expect(incomplete.devices).toEqual(hubDevices.map((device) => ({ ...device, hostId })));
      expect(incomplete.hostStatuses[hostId]).toEqual({
        status: "ready",
        androidDiscoveryIncomplete: true,
        detail:
          "Could not list Android virtual devices (emulator -list-avds, exit code 1). Discovered devices remain available.",
      });
      if (hostId === LOCAL_DEVICE_HOST_ID) {
        expect(incomplete.hostStatusDetail).toBe(incomplete.hostStatuses[hostId]?.detail);
      }

      enumeration = { code: 0, stdout: "Running_AVD\r\nStopped_AVD\nStopped_AVD\n", stderr: "" };
      const recovered = yield* service.retryHost(hostId);
      expect(recovered.devices).toEqual([
        ...hubDevices.map((device) => ({ ...device, hostId })),
        {
          hostId,
          id: "Stopped_AVD",
          name: "Stopped_AVD",
          platform: "android",
          version: "Android",
          booted: false,
          physical: false,
        },
      ]);
      expect(recovered.hostStatuses[hostId]).toEqual({ status: "ready" });
      if (hostId === LOCAL_DEVICE_HOST_ID) expect(recovered.hostStatusDetail).toBeUndefined();
    }).pipe(Effect.provide(ServerSettings.layerTest({ enableDeviceSupport: true }))),
);

it.effect(
  "manual updates install only the selected tool without enabling access or starting helpers",
  () =>
    Effect.gen(function* () {
      const installed: string[] = [];
      const { service, starts, agentStarts, requests } = yield* fixture(
        Effect.void,
        undefined,
        false,
        undefined,
        false,
        (tool) =>
          Effect.sync(() => {
            installed.push(tool);
          }),
      );
      const before = yield* service.state;
      const state = yield* service.updateTool("agent");
      expect(installed).toEqual(["agent"]);
      expect(state.supportsToolUpdate).toBe(true);
      expect(state.hostStatus).toBe(before.hostStatus);
      expect(state.agentAccessEnabled).toBe(before.agentAccessEnabled);
      expect(state.revision).toBeGreaterThan(before.revision);
      expect(starts).toEqual([]);
      expect(agentStarts).toEqual([]);
      expect(requests).toEqual([]);
      yield* service.updateTool("hub");
      expect(installed).toEqual(["agent", "hub"]);
    }),
);

it.effect("reconciles SSH host settings without publishing no-op changes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-device-reconcile-" });
    const settings = yield* ServerSettings.ServerSettingsService;
    // Each change is acknowledged after reconciliation consumed it, so no-ops are observable.
    const changes = yield* Queue.unbounded<{ value: Settings; done: Deferred.Deferred<void> }>();
    const removedFiles: string[] = [];
    const localHost: DeviceHost.DeviceHost["Service"] = {
      id: LOCAL_DEVICE_HOST_ID,
      label: "This machine",
      summary: Effect.succeed({
        id: LOCAL_DEVICE_HOST_ID,
        label: "Local",
        kind: "local",
        platforms: [],
        hubInstalled: false,
        agentDeviceInstalled: false,
      }),
      platformAvailability: (platform) => Effect.succeed({ platform, available: false }),
      current: Effect.succeed(null),
      ensureReady: () => Effect.die("Unexpected device launch"),
      ensureAgentReady: () => Effect.die("Unexpected agent launch"),
      stop: Effect.void,
      stopAgent: Effect.void,
    };
    const service = yield* DeviceService.make.pipe(
      Effect.provideService(DeviceHost.DeviceHost, localHost),
      Effect.provideService(ServerSettings.ServerSettingsService, {
        ...settings,
        subscribeChanges: Effect.succeed(
          Stream.fromQueue(changes).pipe(
            Stream.flatMap(({ value, done }) =>
              Stream.make(value).pipe(
                Stream.concat(
                  Stream.fromEffect(Deferred.succeed(done, undefined)).pipe(Stream.drain),
                ),
              ),
            ),
          ),
        ),
      }),
      Effect.provideService(
        FileSystem.FileSystem,
        FileSystem.makeNoop({
          remove: (file) => Effect.sync(() => void removedFiles.push(file)),
        }),
      ),
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: () => Effect.die("Unexpected helper launch"),
      }),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Unexpected HTTP request")),
      ),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(123),
              stdout: Stream.make(new TextEncoder().encode("hostname 192.0.2.1\nport 22\n")),
              stderr: Stream.empty,
              all: Stream.empty,
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              stdin: Sink.drain,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              unref: Effect.succeed(Effect.void),
            }),
          ),
        ),
      ),
      Effect.provide(Layer.mergeAll(ServerConfig.layerTest(baseDir, baseDir), NetService.layer)),
    );
    const update = Effect.fnUntraced(function* (deviceHosts: ReadonlyArray<SshDeviceHostConfig>) {
      const value = yield* settings.updateSettings({ deviceHosts: [...deviceHosts] });
      const done = yield* Deferred.make<void>();
      yield* Queue.offer(changes, { value, done });
      yield* Deferred.await(done);
      return yield* service.state;
    });

    const initial = yield* service.state;
    expect(yield* update([])).toEqual(initial);

    const host: SshDeviceHostConfig = {
      kind: "ssh",
      id: "remote",
      label: "Remote",
      target: "remote-fixture",
    };
    const added = yield* update([host]);
    expect(added.hosts.map((entry) => entry.id)).toEqual([LOCAL_DEVICE_HOST_ID, host.id]);
    expect(yield* update([{ ...host }])).toEqual(added);

    yield* service.setHostStatus(host.id, { status: "failed", detail: "stale" });
    const removed = yield* update([]);
    expect(removed.hosts.map((entry) => entry.id)).toEqual([LOCAL_DEVICE_HOST_ID]);
    expect(removed.hostStatuses[host.id]).toBeUndefined();
    expect(removedFiles).toHaveLength(1);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        ServerSettings.layerTest(),
        layerSecretResolver,
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  ),
);

it.effect("a failed tool update reports a safe exit failure", () =>
  Effect.gen(function* () {
    const host: DeviceHost.DeviceHost["Service"] = {
      id: LOCAL_DEVICE_HOST_ID,
      label: "This machine",
      summary: Effect.succeed({
        id: LOCAL_DEVICE_HOST_ID,
        kind: "local",
        label: "Test server",
        platforms: [],
        hubInstalled: false,
        agentDeviceInstalled: false,
      }),
      platformAvailability: (platform) => Effect.succeed({ platform, available: false }),
      ensureReady: () => Effect.die("Updating a tool does not start the hub"),
      ensureAgentReady: () => Effect.die("Updating a tool does not start the agent"),
      current: Effect.succeed(null),
      stopAgent: Effect.void,
      stop: Effect.void,
    };
    const npmFailure = {
      code: ChildProcessSpawner.ExitCode(243),
      stdout: "",
      stderr: "npm error EACCES https://private:credential@registry.example.test/expo-device-hub",
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    };
    const service = yield* DeviceService.make.pipe(
      Effect.provideService(DeviceHost.DeviceHost, host),
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: () => Effect.succeed(npmFailure),
      }),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.die("Updating a tool makes no hub requests")),
      ),
    );

    const error = yield* service.updateTool("hub").pipe(Effect.flip);
    expect(error).toMatchObject({
      _tag: "DeviceOperationError",
      reason: "command_failed",
    });
    expect(error.message).toBe(
      "Device update device tool failed: The device command failed (exit code 243).",
    );
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerSettings.layerTest({ enableDeviceSupport: true }),
        layerSecretResolver,
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-device-update-" }),
        NodeCrypto.layer,
        NetService.layer,
      ).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  ),
);

describe("agent session release on close", () => {
  const openClaim = (
    service: DeviceService.DeviceService["Service"],
    threadId: ThreadId,
    deviceId = "Pixel_API_35",
  ) => service.open({ threadId, deviceId, platform: "android" });

  it.effect("releases only the caller's session, keeps the device booted, and is idempotent", () =>
    Effect.gen(function* () {
      const { service, closedSessions, requests } = yield* fixture();
      yield* service.configure({ enabled: true, agentAccessEnabled: true });
      const threadId = ThreadId.make("closing");
      const other = ThreadId.make("other");
      const session = yield* openClaim(service, threadId);
      yield* openClaim(service, other, session.deviceId);
      yield* service.close({ threadId, deviceId: session.deviceId });
      yield* service.close({ threadId, deviceId: session.deviceId });
      const error = yield* service
        .close({ threadId, deviceId: session.deviceId, shutdown: true })
        .pipe(Effect.flip);
      expect(error.message).toContain("no shutdown was attempted");
      const name = yield* agentDeviceSession(threadId, session.hostId, session.deviceId).pipe(
        Effect.provide(NodeCrypto.layer),
      );
      expect(closedSessions).toEqual([
        {
          jsonrpc: "2.0",
          id: name,
          method: "agent_device.command",
          params: { command: "close", session: name, positionals: [], flags: {} },
        },
      ]);
      const state = yield* service.state;
      expect(state.sessions.map((entry) => entry.threadId)).toEqual([other]);
      expect(state.devices.find((entry) => entry.id === session.deviceId)?.booted).toBe(true);
      expect(requests.some((url) => url.endsWith("/shutdown"))).toBe(false);
    }),
  );

  it.effect.each(["reject"] as const)("retains retryable state on %s", (failure) =>
    Effect.gen(function* () {
      let fail = true;
      const { service, requests, closedSessions } = yield* fixture(
        Effect.void,
        undefined,
        false,
        undefined,
        false,
        undefined,
        { onClose: Effect.sync(() => (fail ? failure : "ok")) },
      );
      yield* service.configure({ enabled: true, agentAccessEnabled: true });
      const threadId = ThreadId.make("retry");
      yield* openClaim(service, threadId);
      const exit = yield* Effect.exit(service.close({ threadId, shutdown: true }));
      expect(Exit.isFailure(exit)).toBe(true);
      expect((yield* service.state).sessions).toHaveLength(1);
      expect(requests.some((url) => url.endsWith("/shutdown"))).toBe(false);
      fail = false;
      yield* service.close({ threadId });
      expect((yield* service.state).sessions).toHaveLength(0);
      expect(closedSessions).toHaveLength(2);
    }),
  );

  it.effect.each([true])("accepts a missing agent session, shutdown=%s", (shutdown) =>
    Effect.gen(function* () {
      const { service, requests } = yield* fixture(
        Effect.void,
        undefined,
        false,
        undefined,
        false,
        undefined,
        { onClose: Effect.succeed("missing") },
      );
      yield* service.configure({ enabled: true, agentAccessEnabled: true });
      const threadId = ThreadId.make("no-claim");
      yield* openClaim(service, threadId);
      yield* service.close({ threadId, shutdown });
      expect((yield* service.state).sessions).toHaveLength(0);
      expect(requests.some((url) => url.endsWith("/shutdown"))).toBe(shutdown);
    }),
  );

  it.effect("keeps an idle claim whose thread resumed while its release waited for the lock", () =>
    Effect.gen(function* () {
      const { service, closedSessions } = yield* fixture();
      yield* service.configure({ enabled: true, agentAccessEnabled: true });
      const holder = ThreadId.make("holder");
      const claim = yield* openClaim(service, holder);
      const running = yield* Ref.make(false);
      const reads = yield* Ref.make(0);
      const idle = Ref.update(reads, (count) => count + 1).pipe(
        Effect.andThen(Ref.get(running)),
        Effect.map((isRunning) => !isRunning),
      );
      const locked = yield* Deferred.make<void>();
      const unlock = yield* Deferred.make<void>();
      const blocker = yield* service
        .withLifecycleLock(
          Deferred.succeed(locked, undefined).pipe(Effect.andThen(Deferred.await(unlock))),
        )
        .pipe(Effect.forkChild);
      yield* Deferred.await(locked);
      const releasing = yield* service.releaseIdleClaim(claim, idle).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      // The release is parked on the lock without having judged the holder yet.
      expect(yield* Ref.get(reads)).toBe(0);
      yield* Ref.set(running, true);
      yield* Deferred.succeed(unlock, undefined);
      yield* Fiber.join(blocker);
      expect(yield* Fiber.join(releasing)).toBe(false);
      expect((yield* service.state).sessions).toEqual([claim]);
      expect(closedSessions).toEqual([]);

      yield* service.close({ threadId: holder });
      const reopened = yield* openClaim(service, holder, claim.deviceId);
      yield* Ref.set(running, false);
      // A claim read before a reopen does not release the reopened session.
      expect(yield* service.releaseIdleClaim(claim, idle)).toBe(false);
      expect(yield* service.releaseIdleClaim(reopened, idle)).toBe(true);
      expect((yield* service.state).sessions).toEqual([]);
      expect(closedSessions).toHaveLength(2);
    }),
  );
});

describe("locating a device id across hosts", () => {
  const threadId = ThreadId.make("thread-locate");
  const thisMachine = { id: LOCAL_DEVICE_HOST_ID, label: "This machine" };
  const macMini = { id: "mac-mini", label: "Mac Mini" };
  const listingHost = (
    host: { readonly id: string; readonly label: string },
    ids: ReadonlyArray<string | { readonly id: string; readonly name: string }>,
    options?: {
      readonly list?: (
        defaultList: DeviceHost.DeviceOperations["list"],
      ) => DeviceHost.DeviceOperations["list"];
      readonly ensureAgentReady?: DeviceHost.DeviceHost["Service"]["ensureAgentReady"];
    },
  ): DeviceHost.DeviceHost["Service"] => {
    const devices = ids.map((entry) => ({
      ...(typeof entry === "string" ? { id: entry, name: entry } : entry),
      platform:
        typeof entry !== "string" || entry.startsWith("Pixel")
          ? ("android" as const)
          : ("ios" as const),
      version: "test",
      booted: true,
      physical: false,
    }));
    const defaultList: DeviceHost.DeviceOperations["list"] = Effect.succeed({
      devices,
      detail: undefined,
    });
    const ready: DeviceHost.DeviceHostReady = {
      nodePath: process.execPath,
      hub: { origin: "http://device.test" },
      devices: {
        list: options?.list ? options.list(defaultList) : defaultList,
        boot: (device) => Effect.succeed(device.id),
        attach: () => Effect.void,
        shutdown: () => Effect.void,
        screenshot: () => Effect.succeed(new Uint8Array()),
      },
      // Opening an emulator checks its host for ffmpeg's H.264 encoder.
      run: () => Effect.succeed({ code: 0, stdout: " V....D libx264", stderr: "" }),
      helpers: { serveSimAxSettings: null, serveSimCli: null },
    };
    return {
      ...host,
      summary: Effect.succeed({
        ...host,
        kind: host.id === LOCAL_DEVICE_HOST_ID ? "local" : "ssh",
        platforms: [
          { platform: "ios", available: true },
          { platform: "android", available: true },
        ],
        hubInstalled: true,
        agentDeviceInstalled: false,
      }),
      platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
      ensureReady: () => Effect.succeed(ready),
      ensureAgentReady:
        options?.ensureAgentReady ?? (() => Effect.die("Agent access is not used in this test")),
      current: Effect.succeed(ready),
      stopAgent: Effect.void,
      stop: Effect.void,
    };
  };
  const withHosts = <A, E>(
    hosts: ReadonlyArray<DeviceHost.DeviceHost["Service"]>,
    test: (service: DeviceService.DeviceService["Service"]) => Effect.Effect<A, E>,
    settings: Parameters<typeof ServerSettings.layerTest>[0] = { enableDeviceSupport: true },
  ) =>
    Effect.gen(function* () {
      const service = yield* DeviceService.makeWithHosts(
        new Map(hosts.map((host) => [host.id, host] as const)),
      ).pipe(Effect.provide(NodeCrypto.layer));
      return yield* test(service);
    }).pipe(Effect.provide(ServerSettings.layerTest(settings)), Effect.scoped);
  // An Android AVD name, like Pixel_10 here, can exist on two hosts.
  const withTwoHosts = <A, E>(
    test: (service: DeviceService.DeviceService["Service"]) => Effect.Effect<A, E>,
  ) =>
    withHosts(
      [listingHost(thisMachine, ["Pixel_10"]), listingHost(macMini, ["MAC-UDID", "Pixel_10"])],
      (service) => service.list.pipe(Effect.flatMap(() => test(service))),
    );
  const open = (
    service: DeviceService.DeviceService["Service"],
    hostId: string,
    deviceId: string,
    thread = threadId,
  ) =>
    service.open({
      threadId: thread,
      hostId,
      deviceId: DeviceId.make(deviceId),
      platform: deviceId.startsWith("Pixel") ? "android" : "ios",
    });

  it.effect("finds a device id that exists only on another host", () =>
    withTwoHosts((service) =>
      Effect.gen(function* () {
        const located = yield* service.locateDevice({ deviceId: DeviceId.make("MAC-UDID") });
        expect(Option.getOrUndefined(located)).toMatchObject({
          hostId: "mac-mini",
          id: "MAC-UDID",
        });
      }),
    ),
  );

  it.effect("refuses a device id that exists on two hosts and names both", () =>
    withTwoHosts((service) =>
      Effect.gen(function* () {
        const error = yield* service
          .locateDevice({ deviceId: DeviceId.make("Pixel_10") })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "DeviceHostAmbiguousError", deviceId: "Pixel_10" });
        expect(error.hosts).toHaveLength(2);
        expect(error.hosts).toEqual(expect.arrayContaining([thisMachine, macMini]));
      }),
    ),
  );

  it.effect(
    "finds a running emulator by the AVD name it was opened with on local and remote hosts",
    () =>
      withHosts(
        [
          listingHost(thisMachine, [{ id: "emulator-5554", name: "Medium_Phone" }]),
          listingHost(macMini, [{ id: "emulator-5556", name: "Remote_Fold" }]),
        ],
        (service) =>
          Effect.gen(function* () {
            yield* service.list;
            expect(
              Option.getOrUndefined(
                yield* service.locateDevice({ deviceId: DeviceId.make("Medium_Phone") }),
              ),
            ).toMatchObject({ hostId: LOCAL_DEVICE_HOST_ID, id: "emulator-5554" });
            expect(
              Option.getOrUndefined(
                yield* service.locateDevice({
                  deviceId: DeviceId.make("Remote_Fold"),
                  hostId: "mac-mini",
                }),
              ),
            ).toMatchObject({ hostId: "mac-mini", id: "emulator-5556" });
          }),
      ),
  );

  it.effect("opens a running emulator by its AVD name when it booted before open refreshed", () =>
    withHosts(
      [listingHost(macMini, [{ id: "emulator-5554", name: "T3_Agent_Fold_API37" }])],
      (service) =>
        Effect.gen(function* () {
          const opened = yield* service.open({
            threadId,
            hostId: "mac-mini",
            deviceId: DeviceId.make("T3_Agent_Fold_API37"),
            platform: "android",
          });
          expect(opened).toMatchObject({
            hostId: "mac-mini",
            deviceId: "emulator-5554",
            platform: "android",
          });
        }),
    ),
  );

  it.effect("does not guess between two emulators running the same AVD", () =>
    withHosts(
      [
        listingHost(thisMachine, [
          { id: "emulator-5554", name: "Medium_Phone" },
          { id: "emulator-5556", name: "Medium_Phone" },
        ]),
        listingHost(macMini, [{ id: "emulator-5554", name: "Medium_Phone" }]),
      ],
      (service) =>
        Effect.gen(function* () {
          yield* service.list;
          const deviceId = DeviceId.make("Medium_Phone");
          expect(yield* service.locateDevice({ deviceId }).pipe(Effect.flip)).toMatchObject({
            _tag: "DeviceHostAmbiguousError",
          });
          expect(yield* service.locateDevice({ deviceId, hostId: LOCAL_DEVICE_HOST_ID })).toEqual(
            Option.none(),
          );
          expect(
            Option.getOrUndefined(yield* service.locateDevice({ deviceId, hostId: "mac-mini" })),
          ).toMatchObject({ hostId: "mac-mini", id: "emulator-5554" });
          expect(
            yield* service
              .open({
                threadId,
                hostId: LOCAL_DEVICE_HOST_ID,
                deviceId,
                platform: "android",
              })
              .pipe(Effect.flip),
          ).toMatchObject({ _tag: "DeviceNotFoundError" });
        }),
    ),
  );

  it.effect("prefers a listed id to another host's emulator running that AVD", () =>
    withHosts(
      [
        listingHost(thisMachine, [{ id: "Medium_Phone", name: "Medium_Phone" }]),
        listingHost(macMini, [{ id: "emulator-5554", name: "Medium_Phone" }]),
      ],
      (service) =>
        Effect.gen(function* () {
          yield* service.list;
          const deviceId = DeviceId.make("Medium_Phone");
          expect(Option.getOrUndefined(yield* service.locateDevice({ deviceId }))).toMatchObject({
            hostId: LOCAL_DEVICE_HOST_ID,
            id: "Medium_Phone",
          });
          expect(
            Option.getOrUndefined(yield* service.locateDevice({ deviceId, hostId: "mac-mini" })),
          ).toMatchObject({ hostId: "mac-mini", id: "emulator-5554" });
        }),
    ),
  );

  it.effect(
    "reports a failed device list before matching another host or an AVD name, even after a readiness check",
    () => {
      let listed = false;
      return withHosts(
        [
          listingHost(thisMachine, [{ id: "emulator-5554", name: "Medium_Phone" }], {
            list: (defaultList) =>
              Effect.suspend(() => {
                if (!listed) {
                  listed = true;
                  return defaultList;
                }
                return Effect.fail(
                  new DeviceOperationError({
                    operation: "list devices",
                    reason: "request_failed",
                    cause: null,
                  }),
                );
              }),
          }),
          listingHost(macMini, ["MAC-UDID", { id: "emulator-5554", name: "Medium_Phone" }]),
        ],
        (service) =>
          Effect.gen(function* () {
            yield* service.list;
            yield* service.list;
            // A successful readiness check without a new listing must not erase the failed listing.
            yield* service.readiness(LOCAL_DEVICE_HOST_ID);
            for (const input of [
              { deviceId: DeviceId.make("MAC-UDID"), hostId: LOCAL_DEVICE_HOST_ID },
              { deviceId: DeviceId.make("Medium_Phone") },
            ]) {
              expect(yield* service.locateDevice(input).pipe(Effect.flip)).toMatchObject({
                _tag: "DeviceListFailedError",
                hosts: [{ id: LOCAL_DEVICE_HOST_ID }],
              });
            }
          }),
      );
    },
  );

  it.effect("does not treat an agent-readiness failure as a failed device listing", () =>
    withHosts(
      [
        listingHost(thisMachine, [{ id: "emulator-5554", name: "Medium_Phone" }], {
          ensureAgentReady: () =>
            Effect.fail(
              new DeviceHost.DeviceHostError({
                hostId: LOCAL_DEVICE_HOST_ID,
                step: "agent",
                cause: new Error("agent daemon down"),
              }),
            ),
        }),
      ],
      (service) =>
        Effect.gen(function* () {
          yield* service.list;
          yield* service.agentReadinessIfSupported(LOCAL_DEVICE_HOST_ID).pipe(Effect.ignore);
          yield* service.retryHost(LOCAL_DEVICE_HOST_ID);
          expect(
            Option.getOrUndefined(
              yield* service.locateDevice({ deviceId: DeviceId.make("Medium_Phone") }),
            ),
          ).toMatchObject({ hostId: LOCAL_DEVICE_HOST_ID, id: "emulator-5554" });
        }),
      { enableDeviceSupport: true, enableAgentDeviceAccess: true },
    ),
  );

  it.effect(
    "records listing failures from open and preserves them if agent configuration fails",
    () => {
      let failList = false;
      return withHosts(
        [
          listingHost(thisMachine, [], {
            list: (defaultList) =>
              Effect.suspend(() =>
                failList
                  ? Effect.fail(
                      new DeviceOperationError({
                        operation: "list",
                        reason: "request_failed",
                        cause: null,
                      }),
                    )
                  : defaultList,
              ),
            ensureAgentReady: () =>
              Effect.fail(
                new DeviceHost.DeviceHostError({
                  hostId: LOCAL_DEVICE_HOST_ID,
                  step: "agent",
                  cause: new Error("agent daemon down"),
                }),
              ),
          }),
          listingHost(macMini, [{ id: "emulator-5554", name: "Medium_Phone" }]),
        ],
        (service) =>
          Effect.gen(function* () {
            yield* service.list;
            failList = true;
            expect(
              yield* service
                .open({
                  threadId,
                  hostId: LOCAL_DEVICE_HOST_ID,
                  deviceId: DeviceId.make("Medium_Phone"),
                  platform: "android",
                })
                .pipe(Effect.flip),
            ).toMatchObject({ _tag: "DeviceOperationError", operation: "list" });
            yield* service.configure({ agentAccessEnabled: true }).pipe(Effect.ignore);
            expect(
              yield* service
                .locateDevice({ deviceId: DeviceId.make("Medium_Phone") })
                .pipe(Effect.flip),
            ).toMatchObject({
              _tag: "DeviceListFailedError",
              hosts: [{ id: LOCAL_DEVICE_HOST_ID }],
            });
          }),
      );
    },
  );

  it.effect(
    "finds a running Android AVD when only iOS discovery is incomplete, and still guards true misses and Android failures",
    () =>
      withHosts(
        [
          listingHost(thisMachine, [{ id: "emulator-5554", name: "Medium_Phone" }], {
            list: (defaultList) =>
              defaultList.pipe(
                Effect.map((result) => ({
                  ...result,
                  detail: simctlMessage,
                  incompletePlatforms: ["ios"] as const,
                })),
              ),
          }),
          listingHost(macMini, [], {
            list: () =>
              Effect.succeed({
                devices: [],
                detail: undefined,
                androidDiscoveryIncomplete: true,
              }),
          }),
        ],
        (service) =>
          Effect.gen(function* () {
            yield* service.list;
            expect(
              Option.getOrUndefined(
                yield* service.locateDevice({
                  deviceId: DeviceId.make("Medium_Phone"),
                  hostId: LOCAL_DEVICE_HOST_ID,
                }),
              ),
            ).toMatchObject({ hostId: LOCAL_DEVICE_HOST_ID, id: "emulator-5554" });
            expect(
              yield* service
                .locateDevice({
                  deviceId: DeviceId.make("Missing_iPhone"),
                  hostId: LOCAL_DEVICE_HOST_ID,
                })
                .pipe(Effect.flip),
            ).toMatchObject({
              _tag: "DeviceListFailedError",
              hosts: [{ id: LOCAL_DEVICE_HOST_ID, detail: simctlMessage }],
            });
            expect(
              yield* service
                .locateDevice({ deviceId: DeviceId.make("Medium_Phone") })
                .pipe(Effect.flip),
            ).toMatchObject({
              _tag: "DeviceListFailedError",
              hosts: expect.arrayContaining([
                expect.objectContaining({
                  id: macMini.id,
                  detail: "Device listing was incomplete.",
                }),
              ]),
            });
          }),
      ),
  );

  it.effect(
    "does not open a retained emulator by AVD name after an incomplete Android listing, while exact id still works",
    () => {
      let incomplete = false;
      return withHosts(
        [
          listingHost(thisMachine, [{ id: "emulator-5554", name: "Medium_Phone" }], {
            list: (defaultList) =>
              Effect.suspend((): DeviceHost.DeviceOperations["list"] =>
                incomplete
                  ? Effect.succeed({
                      devices: [],
                      detail: "adb devices timed out",
                      incompletePlatforms: ["android"] as const,
                    })
                  : defaultList,
              ),
          }),
        ],
        (service) =>
          Effect.gen(function* () {
            yield* service.list;
            incomplete = true;
            expect(
              yield* service
                .open({
                  threadId,
                  hostId: LOCAL_DEVICE_HOST_ID,
                  deviceId: DeviceId.make("Medium_Phone"),
                  platform: "android",
                })
                .pipe(Effect.flip),
            ).toMatchObject({
              _tag: "DeviceOperationError",
              operation: "list",
              reason: "request_failed",
              cause: {
                _tag: "DeviceListFailedError",
                deviceId: "Medium_Phone",
                hosts: [{ id: LOCAL_DEVICE_HOST_ID, detail: "adb devices timed out" }],
              },
            });
            expect(
              yield* service.open({
                threadId,
                hostId: LOCAL_DEVICE_HOST_ID,
                deviceId: DeviceId.make("emulator-5554"),
                platform: "android",
              }),
            ).toMatchObject({ hostId: LOCAL_DEVICE_HOST_ID, deviceId: "emulator-5554" });
          }),
      );
    },
  );

  it.effect("finds an open device by id on whichever host it is on", () =>
    withTwoHosts((service) =>
      Effect.gen(function* () {
        yield* open(service, "mac-mini", "MAC-UDID");
        const deviceId = DeviceId.make("MAC-UDID");
        expect(
          Option.getOrUndefined(yield* service.locateSession({ threadId, deviceId })),
        ).toMatchObject({ threadId, hostId: "mac-mini", deviceId });
        const error = yield* service
          .locateSession({ threadId, deviceId, hostId: LOCAL_DEVICE_HOST_ID })
          .pipe(Effect.flip);
        expect(error).toMatchObject({
          _tag: "DeviceOnOtherHostError",
          host: thisMachine,
          hosts: [macMini],
        });
      }),
    ),
  );
});

describe("Android boot and stream readiness", () => {
  const avd = {
    id: "Medium_Phone_API_37.0",
    name: "Medium_Phone_API_37.0",
    version: "Android",
    platform: "android" as const,
    booted: false,
    physical: false,
  };
  const makeOps = (http: HttpClient.HttpClient, run: DeviceHost.DeviceHostReady["run"]) =>
    makeDeviceHubOperations({
      hostId: LOCAL_DEVICE_HOST_ID,
      origin: "http://device.test",
      http,
      run,
      platformAvailable: () => Effect.succeed(true),
    });

  it.effect("waits for sys.boot_completed=1 beyond the hub boot window and warms serve-emu", () =>
    Effect.gen(function* () {
      let bootCompletedPolls = 0;
      let healthCalls = 0;
      let warmed = false;
      const bootStarted = yield* Deferred.make<void>();
      const bootPollReady = yield* Deferred.make<void>();
      const healthStarted = yield* Deferred.make<void>();

      const operations = makeOps(
        HttpClient.make((request) =>
          Effect.gen(function* () {
            const url = new URL(request.url);
            if (url.pathname === "/api/devices/boot") {
              yield* Deferred.succeed(bootStarted, undefined);
              // 178 s boot + 3 s getprop polling crosses 180 s, proving post-boot gets its own budget.
              yield* Effect.sleep(Duration.seconds(178));
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ ok: true, serial: "emulator-5554" }),
              );
            }
            if (url.pathname === "/vendor/serve-emu/health") {
              expect(url.searchParams.get("device")).toBe("emulator-5554");
              healthCalls++;
              if (healthCalls === 1) {
                yield* Deferred.succeed(healthStarted, undefined);
                // Cold serve-emu init can outlast the client's 15 s first-frame timer.
                yield* Effect.sleep(Duration.seconds(20));
                return HttpClientResponse.fromWeb(
                  request,
                  Response.json({ ok: false, error: "transient scrcpy error" }, { status: 503 }),
                );
              }
              warmed = true;
              return HttpClientResponse.fromWeb(
                request,
                Response.json({ ok: true, status: "streaming" }),
              );
            }
            throw new Error(`Unexpected hub request: ${request.url}`);
          }),
        ),
        (command, args) =>
          Effect.gen(function* () {
            if (command === "adb" && args.includes("sys.boot_completed")) {
              bootCompletedPolls++;
              if (bootCompletedPolls === 1) yield* Deferred.succeed(bootPollReady, undefined);
              return { code: 0, stdout: bootCompletedPolls >= 3 ? "1\r\n" : "\n", stderr: "" };
            }
            return {
              code: 0,
              stdout: "List of devices attached\nemulator-5554\tdevice\n",
              stderr: "",
            };
          }),
      );

      const booting = yield* Effect.forkChild(operations.boot(avd));
      yield* Deferred.await(bootStarted);
      yield* TestClock.adjust(Duration.seconds(178));
      yield* Deferred.await(bootPollReady);
      expect(healthCalls).toBe(0);

      yield* TestClock.adjust(Duration.millis(1_500));
      expect(healthCalls).toBe(0);
      yield* TestClock.adjust(Duration.millis(1_500));
      yield* Deferred.await(healthStarted);

      yield* TestClock.adjust(Duration.seconds(20));
      yield* TestClock.adjust(Duration.seconds(2));

      expect(yield* Fiber.join(booting)).toBe("emulator-5554");
      expect(warmed).toBe(true);
    }),
  );

  it.effect("stops a failed boot's emulator only once adb lists it", () =>
    Effect.gen(function* () {
      let registered = false;
      const shutdowns: string[] = [];
      const firstListing = yield* Deferred.make<void>();
      const operations = makeOps(
        HttpClient.make((request) =>
          // oxlint-disable-next-line eslint/require-yield -- a fake HTTP handler: the generator turns its thrown "Missing shutdown body" into a defect and needs no effect to yield
          Effect.gen(function* () {
            if (new URL(request.url).pathname === "/api/devices/shutdown") {
              if (request.body._tag !== "Uint8Array") throw new Error("Missing shutdown body");
              shutdowns.push(new TextDecoder().decode(request.body.body));
              return HttpClientResponse.fromWeb(request, Response.json({ ok: true }));
            }
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                ok: false,
                id: "emulator-5554",
                serial: "emulator-5554",
                error: `Failed while waiting for ${avd.id} to come online`,
              }),
            );
          }),
        ),
        () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(firstListing, undefined);
            return {
              code: 0,
              stdout: `List of devices attached\n${registered ? "emulator-5554\toffline\n" : ""}`,
              stderr: "",
            };
          }),
      );
      const booting = yield* Effect.forkChild(operations.boot(avd));
      yield* Deferred.await(firstListing);
      yield* TestClock.adjust(Duration.millis(1_500));
      expect(shutdowns).toEqual([]);

      registered = true;
      yield* TestClock.adjust(Duration.millis(1_500));
      const error = yield* Effect.flip(Fiber.join(booting));
      expect(error._tag).toBe("DeviceBootError");
      expect(shutdowns.map((body) => decodeJson(body))).toEqual([
        { platform: "android", id: "emulator-5554" },
      ]);
    }),
  );

  it.effect("stops the emulator when the hub's own 180 s adb wait times out", () =>
    Effect.gen(function* () {
      const shutdowns: string[] = [];
      const bootStarted = yield* Deferred.make<void>();
      const operations = makeOps(
        HttpClient.make((request) =>
          Effect.gen(function* () {
            if (new URL(request.url).pathname === "/api/devices/shutdown") {
              if (request.body._tag !== "Uint8Array") throw new Error("Missing shutdown body");
              shutdowns.push(new TextDecoder().decode(request.body.body));
              return HttpClientResponse.fromWeb(request, Response.json({ ok: true }));
            }
            yield* Deferred.succeed(bootStarted, undefined);
            // expo-device-hub 0.26.1 spawns the emulator, then waits 180 s for adb to come online.
            yield* Effect.sleep(Duration.seconds(185));
            return HttpClientResponse.fromWeb(
              request,
              Response.json({
                ok: false,
                id: "emulator-5554",
                serial: "emulator-5554",
                error: "Timed out waiting for the emulator to come online",
              }),
            );
          }),
        ),
        () =>
          Effect.succeed({
            code: 0,
            stdout: "List of devices attached\nemulator-5554\tunauthorized\n",
            stderr: "",
          }),
      );
      const booting = yield* Effect.forkChild(operations.boot(avd));
      yield* Deferred.await(bootStarted);
      yield* TestClock.adjust(Duration.seconds(185));
      yield* TestClock.adjust(Duration.seconds(5));
      const error = yield* Effect.flip(Fiber.join(booting));
      expect(error._tag).toBe("DeviceBootError");
      expect(shutdowns.map((body) => decodeJson(body))).toEqual([
        { platform: "android", id: "emulator-5554" },
      ]);
    }),
  );

  it.effect("fails with launch_failed after a confirmed emulator exit", () =>
    Effect.gen(function* () {
      const firstOmission = yield* Deferred.make<void>();
      const operations = makeOps(
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ ok: true, serial: "emulator-5554" }),
            ),
          ),
        ),
        (command, args) =>
          Effect.gen(function* () {
            if (command === "adb" && args.includes("sys.boot_completed")) {
              return { code: 1, stdout: "", stderr: "adb: device 'emulator-5554' not found" };
            }
            yield* Deferred.succeed(firstOmission, undefined);
            return { code: 0, stdout: "List of devices attached\n", stderr: "" };
          }),
      );
      const booting = yield* Effect.forkChild(operations.boot(avd));
      yield* Deferred.await(firstOmission);
      yield* TestClock.adjust(Duration.millis(1_500));
      const error = yield* Effect.flip(Fiber.join(booting));
      expect(error).toMatchObject({
        _tag: "DeviceBootError",
        deviceId: avd.id,
        reason: "launch_failed",
      });
    }),
  );
});
