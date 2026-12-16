import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ServerSettings from "../serverSettings.ts";
import { releaseAgentDeviceSession } from "./AgentDeviceTarget.ts";
import * as DeviceHost from "./DeviceHost.ts";
import { makeDeviceHubOperations } from "./DeviceHubOperations.ts";
import * as DeviceService from "./DeviceService.ts";

it.effect("keeps hosts independent when serials collide and another host fails", () =>
  Effect.gen(function* () {
    const shutdowns: string[] = [];
    const queryEntered = yield* Deferred.make<void>();
    const finishQuery = yield* Deferred.make<void>();
    const progress: string[] = [];
    let retiring = false;
    let paused = false;
    const http = HttpClient.make((request) =>
      Effect.gen(function* () {
        if (retiring && !paused && request.url === "http://a/api/devices") {
          paused = true;
          yield* Deferred.succeed(queryEntered, undefined);
          yield* Deferred.await(finishQuery);
          progress.push("discovery completed");
        }
        if (request.url.endsWith("/shutdown")) {
          shutdowns.push(request.url);
          return HttpClientResponse.fromWeb(request, Response.json({ ok: true }));
        }
        return HttpClientResponse.fromWeb(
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
        );
      }),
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
          Effect.sync(() => {
            if (retiring && id === "b") progress.push("healthy host ready");
          }).pipe(
            Effect.andThen(
              failed
                ? Effect.fail(
                    new DeviceHost.DeviceHostError({
                      hostId: id,
                      step: "connect",
                      cause: new Error("offline"),
                    }),
                  )
                : Effect.succeed(ready),
            ),
          ),
        ensureAgentReady: () => Effect.succeed(ready),
        current: Effect.succeed(ready),
        releaseAgentSession: ready.releaseAgentSession!,
        stopAgent: Effect.void,
        stop: Effect.void,
      };
    };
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
    const session = (yield* service.state).sessions.find((session) => session.hostId === "a")!;
    retiring = true;
    const cleanup = yield* service
      .closeRetired(session, Effect.succeed(true))
      .pipe(Effect.forkChild);
    yield* Deferred.await(queryEntered);
    const healthy = yield* service
      .readiness("b")
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.succeed(finishQuery, undefined);
    yield* Fiber.join(cleanup);
    yield* Fiber.join(healthy);
    expect(progress).toEqual(["healthy host ready", "discovery completed"]);
    const state = yield* service.state;
    expect(state.devices).toHaveLength(2);
    expect(state.sessions.map((session) => session.hostId)).toEqual(["b"]);
    expect(shutdowns).toEqual(["http://a/api/devices/shutdown"]);
    expect(state.devices.find((device) => device.hostId === "b")?.booted).toBe(true);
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
