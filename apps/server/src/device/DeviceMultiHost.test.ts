import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { LOCAL_DEVICE_HOST_ID } from "@t3tools/contracts/device";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ServerSettings from "../serverSettings.ts";
import { releaseAgentDeviceSession } from "./AgentDeviceTarget.ts";
import * as DeviceHost from "./DeviceHost.ts";
import { makeDeviceHubOperations } from "./DeviceHubOperations.ts";
import * as DeviceService from "./DeviceService.ts";

const http = HttpClient.make((request) =>
  Effect.succeed(
    HttpClientResponse.fromWeb(
      request,
      Response.json(
        request.url.endsWith("/rpc")
          ? { result: { ok: true } }
          : {
              simulators: [],
              emulators: [
                {
                  id: "emulator-5554",
                  name: "Pixel",
                  version: "36",
                  platform: "android",
                  booted: true,
                  physical: false,
                },
              ],
            },
      ),
    ),
  ),
);
const host = (id: string, failed = false): DeviceHost.DeviceHost["Service"] => {
  const run = (command: string) =>
    Effect.succeed({
      stdout: command === "emulator" ? "" : " V....D libx264",
      stderr: "",
      code: 0,
    });
  const ready: DeviceHost.DeviceHostAgentReady = {
    nodePath: process.execPath,
    hub: { origin: `http://${id}` },
    devices: makeDeviceHubOperations({
      hostId: id,
      origin: `http://${id}`,
      http,
      run,
      platformAvailable: () => Effect.succeed(true),
    }),
    agentDevice: { baseUrl: `http://${id}`, token: "test", entryPath: "/agent-device" },
    releaseAgentSession: releaseAgentDeviceSession(http, {
      baseUrl: `http://${id}`,
      token: "test",
    }),
    run,
    helpers: { serveSimAxSettings: null, serveSimCli: null },
  };
  return {
    id,
    label: id,
    summary: Effect.succeed({
      id,
      label: id,
      kind: id === "b" ? "ssh" : "local",
      hubInstalled: true,
      agentDeviceInstalled: true,
      platforms: id === "b" ? [] : [{ platform: "android", available: true }],
    }),
    platformAvailability: (platform) => Effect.succeed({ platform, available: true }),
    ensureReady: () =>
      failed
        ? Effect.fail(
            new DeviceHost.DeviceHostError({
              hostId: id,
              step: "connect",
              cause: new Error("offline"),
            }),
          )
        : Effect.succeed(ready),
    ensureAgentReady: () => Effect.succeed(ready),
    current: Effect.succeed(ready),
    stopAgent: Effect.void,
    stop: Effect.void,
  };
};

it.effect("keeps hosts independent when serials collide and another host fails", () =>
  Effect.gen(function* () {
    const hosts = new Map(["a", "b", "offline"].map((id) => [id, host(id, id === "offline")]));
    const writeStarted = yield* Deferred.make<void>();
    const finishWrite = yield* Deferred.make<void>();
    const order: string[] = [];
    const service = yield* DeviceService.makeWithHosts(hosts, undefined, () =>
      Effect.gen(function* () {
        order.push("write started");
        yield* Deferred.succeed(writeStarted, undefined);
        yield* Deferred.await(finishWrite);
        order.push("write finished");
        return "/host-config.json";
      }),
    ).pipe(Effect.provide(NodeCrypto.layer));
    const settings = yield* ServerSettings.ServerSettingsService;
    yield* settings.updateSettings({ enableDeviceSupport: true });
    expect(yield* service.agentReadinessIfSupported("b")).not.toBeNull();
    const listed = yield* service.list;
    expect(listed.devices.map((device) => device.hostId).sort()).toEqual(["a", "b"]);
    expect(listed.hostStatus).toBe("idle");
    expect(listed.hostStatuses.offline?.status).toBe("failed");
    const threadId = ThreadId.make("thread");
    for (const hostId of ["a", "b"])
      yield* service.open({ threadId, hostId, deviceId: "emulator-5554", platform: "android" });
    yield* service.close({ threadId, hostId: "a", deviceId: "emulator-5554" });
    const state = yield* service.state;
    expect(state.devices).toHaveLength(2);
    expect(state.sessions.map((session) => session.hostId)).toEqual(["b"]);
    expect(state.hostStatuses.a?.status).toBe("ready");
    expect(state.hostStatuses.offline?.status).toBe("failed");
    const targeting = yield* service
      .agentTarget({ threadId, hostId: "b", deviceId: "emulator-5554" })
      .pipe(Effect.forkChild);
    yield* Deferred.await(writeStarted);
    const replacing = yield* service
      .withLifecycleLock(
        Effect.gen(function* () {
          order.push("replace");
          hosts.set("b", host("b"));
          yield* service.refreshHosts;
        }),
      )
      .pipe(Effect.forkChild);
    yield* Deferred.succeed(finishWrite, undefined);
    yield* Fiber.join(targeting);
    yield* Fiber.join(replacing);
    expect(order).toEqual(["write started", "write finished", "replace"]);
    const replaced = yield* service.state;
    expect(replaced.sessions).toEqual([]);
    expect(replaced.devices.map((device) => device.hostId)).toEqual(["a"]);
    expect(replaced.hostStatuses.b).toBeUndefined();
    yield* service.open({ threadId, hostId: "b", deviceId: "emulator-5554", platform: "android" });
    hosts.delete("b");
    yield* service.refreshHosts;
    yield* service.setHostStatus("b", { status: "ready" });
    expect((yield* service.state).hostStatuses.b).toBeUndefined();
    expect((yield* service.state).sessions).toEqual([]);
    yield* service.agentReadinessIfSupported("a");
    expect((yield* service.state).hostStatuses.a?.status).toBe("ready");
    yield* service.configure({ enabled: false });
    expect((yield* service.state).hostStatuses).toEqual({});
  }).pipe(
    Effect.provide(
      ServerSettings.layerTest({
        enableDeviceSupport: false,
        enableAgentDeviceAccess: true,
      }),
    ),
  ),
);

it.effect("keeps this machine off as a device host while remote hosts work", () =>
  Effect.gen(function* () {
    let started = 0;
    const local = host(LOCAL_DEVICE_HOST_ID);
    const counted: DeviceHost.DeviceHost["Service"] = {
      ...local,
      ensureReady: (onPhase) => Effect.suspend(() => (started++, local.ensureReady(onPhase))),
      ensureAgentReady: (onPhase) =>
        Effect.suspend(() => (started++, local.ensureAgentReady(onPhase))),
    };
    const hosts = new Map([
      [LOCAL_DEVICE_HOST_ID, DeviceService.localDeviceHostOff(counted)],
      ["b", host("b")],
    ]);
    const service = yield* DeviceService.makeWithHosts(hosts, undefined, () =>
      Effect.succeed("/host-config.json"),
    ).pipe(Effect.provide(NodeCrypto.layer));
    const threadId = ThreadId.make("thread");

    const localSummary = (yield* service.state).hosts.find((h) => h.id === LOCAL_DEVICE_HOST_ID);
    expect(localSummary?.platforms).toEqual([
      {
        platform: "android",
        available: false,
        reason: DeviceService.LOCAL_DEVICE_HOST_OFF_REASON,
      },
    ]);
    expect(yield* service.readinessIfSupported(LOCAL_DEVICE_HOST_ID)).toBeNull();
    expect(yield* service.agentReadinessIfSupported(LOCAL_DEVICE_HOST_ID)).toBeNull();
    const refused = yield* service.readiness(LOCAL_DEVICE_HOST_ID).pipe(Effect.flip);
    expect(refused).toMatchObject({
      _tag: "DeviceHostUnavailableError",
      reason: DeviceService.LOCAL_DEVICE_HOST_OFF_REASON,
    });
    const openLocal = yield* service
      .open({ threadId, deviceId: "emulator-5554", platform: "android" })
      .pipe(Effect.flip);
    expect(openLocal).toMatchObject({ reason: DeviceService.LOCAL_DEVICE_HOST_OFF_REASON });
    expect(started).toBe(0);

    yield* service.open({ threadId, hostId: "b", deviceId: "emulator-5554", platform: "android" });
    const state = yield* service.state;
    expect(state.devices.map((device) => device.hostId)).toEqual(["b"]);
    expect(state.sessions.map((session) => session.hostId)).toEqual(["b"]);
  }).pipe(
    Effect.provide(
      ServerSettings.layerTest({
        enableDeviceSupport: true,
        enableAgentDeviceAccess: true,
        localDeviceHostEnabled: false,
      }),
    ),
  ),
);
