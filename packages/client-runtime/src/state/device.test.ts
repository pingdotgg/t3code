import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createDeviceEnvironmentAtoms } from "./device.ts";

it.effect("sends other device commands while a retry waits for an unreachable host", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("environment");
    const sent = yield* Queue.unbounded<string>();
    const held = (method: string) => () =>
      Queue.offer(sent, method).pipe(Effect.andThen(Effect.never));
    const client = {
      [WS_METHODS.deviceList]: held("list"),
      [WS_METHODS.deviceConfigure]: held("configure"),
      [WS_METHODS.deviceShutdown]: held("shutdown"),
    } as unknown as RpcSession["client"];
    const supervisor = EnvironmentSupervisor.of({
      target: { environmentId, label: "Environment" },
      session: yield* SubscriptionRef.make(Option.some({ client })),
    } as unknown as EnvironmentSupervisor["Service"]);
    const environment = EnvironmentRegistry.of({
      run: (_id, effect) => Effect.provideService(effect, EnvironmentSupervisor, supervisor),
    } as Pick<EnvironmentRegistry["Service"], "run"> as EnvironmentRegistry["Service"]);
    const devices = createDeviceEnvironmentAtoms(
      Atom.runtime(Layer.succeed(EnvironmentRegistry, environment)),
    );
    const registry = yield* Effect.acquireRelease(
      Effect.sync(() => AtomRegistry.make()),
      (registry) => Effect.sync(() => registry.dispose()),
    );

    const retry = yield* devices.list
      .run(registry, { environmentId, input: { retryHostId: "offline" } })
      .pipe(Effect.forkScoped);
    expect(yield* Queue.take(sent)).toBe("list");
    yield* devices.shutdown
      .run(registry, {
        environmentId,
        input: { hostId: "local", deviceId: "simulator", platform: "ios" },
      })
      .pipe(Effect.forkScoped);
    expect(yield* Queue.take(sent)).toBe("shutdown");
    yield* devices.configure
      .run(registry, { environmentId, input: { enabled: false } })
      .pipe(Effect.forkScoped);
    expect(yield* Queue.take(sent)).toBe("configure");
    expect(retry.pollUnsafe()).toBeUndefined();
    yield* Fiber.interrupt(retry);
  }),
);
