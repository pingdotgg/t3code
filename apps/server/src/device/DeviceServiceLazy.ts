import {
  DeviceEasAccountError,
  DeviceOperationError,
  DeviceSimlockIdentityError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import type * as DeviceServiceImpl from "./DeviceService.ts";
import { DeviceService } from "./DeviceServiceTag.ts";

type DeviceServiceLiveEnv = Layer.Services<typeof DeviceServiceImpl.layer>;

const isDeviceOperationError = Schema.is(DeviceOperationError);

let liveModulePromise: Promise<typeof DeviceServiceImpl> | undefined;
const loadDeviceServiceLive = (): Promise<typeof DeviceServiceImpl> =>
  (liveModulePromise ??= import("./DeviceService.ts").catch((error) => {
    liveModulePromise = undefined;
    throw error;
  }));

export const layer: Layer.Layer<DeviceService, never, DeviceServiceLiveEnv> = Layer.effect(
  DeviceService,
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const services = yield* Effect.context<DeviceServiceLiveEnv>();
    const mutex = yield* Semaphore.make(1);
    let cached: DeviceService["Service"] | undefined;

    const load: Effect.Effect<DeviceService["Service"], DeviceOperationError> = mutex.withPermits(
      1,
    )(
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (cached !== undefined) return cached;
          const mod = yield* Effect.tryPromise({
            try: loadDeviceServiceLive,
            catch: (cause) =>
              new DeviceOperationError({
                operation: "load device service",
                reason: "request_failed",
                cause,
              }),
          });
          const built = yield* Layer.buildWithScope(mod.layer, scope).pipe(
            Effect.provideContext(services),
            Effect.mapError((cause) =>
              isDeviceOperationError(cause)
                ? cause
                : new DeviceOperationError({
                    operation: "initialize device service",
                    reason: "request_failed",
                    cause,
                  }),
            ),
          );
          cached = Context.get(built, DeviceService);
          return cached;
        }),
      ),
    );

    return DeviceService.of({
      testHost: Effect.fn("DeviceService.testHost")(function* (config) {
        return yield* (yield* load).testHost(config);
      }),
      easAccount: Effect.fn("DeviceService.easAccount")(function* (input) {
        const service = yield* load.pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Device service failed to initialize.", { cause }),
          ),
          Effect.mapError(
            () => new DeviceEasAccountError({ reason: "Could not initialize device service." }),
          ),
        );
        return yield* service.easAccount(input);
      }),
      simlockIdentity: Effect.fn("DeviceService.simlockIdentity")(function* (input) {
        const service = yield* load.pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Device service failed to initialize.", { cause }),
          ),
          Effect.mapError(
            () =>
              new DeviceSimlockIdentityError({ reason: "Could not initialize device service." }),
          ),
        );
        return yield* service.simlockIdentity(input);
      }),
      agentTarget: Effect.fn("DeviceService.agentTarget")(function* (input) {
        return yield* (yield* load).agentTarget(input);
      }),
      agentLauncher: Effect.fn("DeviceService.agentLauncher")(function* (input) {
        return yield* (yield* load).agentLauncher(input);
      }),
      state: Effect.flatMap(Effect.orDie(load), (service) => service.state),
      subscribe: Effect.flatMap(Effect.orDie(load), (service) => service.subscribe),
      configure: Effect.fn("DeviceService.configure")(function* (input) {
        return yield* (yield* load).configure(input);
      }),
      list: Effect.flatMap(load, (service) => service.list),
      updateTool: Effect.fn("DeviceService.updateTool")(function* (tool) {
        return yield* (yield* load).updateTool(tool);
      }),
      inspect: Effect.flatMap(Effect.orDie(load), (service) => service.inspect),
      retryHost: Effect.fn("DeviceService.retryHost")(function* (hostId) {
        return yield* (yield* load).retryHost(hostId);
      }),
      open: Effect.fn("DeviceService.open")(function* (input, context) {
        return yield* (yield* load).open(input, context);
      }),
      close: Effect.fn("DeviceService.close")(function* (input) {
        if (cached === undefined) return;
        return yield* cached.close(input);
      }),
      shutdown: Effect.fn("DeviceService.shutdown")(function* (input) {
        return yield* (yield* load).shutdown(input);
      }),
      detail: Effect.fn("DeviceService.detail")(function* (input) {
        return yield* (yield* load).detail(input);
      }),
      action: Effect.fn("DeviceService.action")(function* (input) {
        return yield* (yield* load).action(input);
      }),
      screenshot: Effect.fn("DeviceService.screenshot")(function* (input) {
        return yield* (yield* load).screenshot(input);
      }),
      locateDevice: Effect.fn("DeviceService.locateDevice")(function* (input) {
        const service = yield* Effect.orDie(load);
        return yield* service.locateDevice(input);
      }),
      locateSession: Effect.fn("DeviceService.locateSession")(function* (input) {
        if (cached === undefined) return Option.none();
        return yield* cached.locateSession(input);
      }),
      readiness: Effect.fn("DeviceService.readiness")(function* (hostId) {
        return yield* (yield* load).readiness(hostId);
      }),
      readinessIfSupported: Effect.fn("DeviceService.readinessIfSupported")(function* (hostId) {
        return yield* (yield* load).readinessIfSupported(hostId);
      }),
      agentReadinessIfSupported: Effect.fn("DeviceService.agentReadinessIfSupported")(
        function* (hostId) {
          return yield* (yield* load).agentReadinessIfSupported(hostId);
        },
      ),
      currentReadiness: Effect.fn("DeviceService.currentReadiness")(function* (hostId) {
        if (cached === undefined) return null;
        return yield* cached.currentReadiness(hostId);
      }),
      sessionsForThread: Effect.fn("DeviceService.sessionsForThread")(function* (threadId) {
        if (cached === undefined) return [];
        return yield* cached.sessionsForThread(threadId);
      }),
      agentClaims: Effect.fn("DeviceService.agentClaims")(function* (input) {
        if (cached === undefined) return [];
        return yield* cached.agentClaims(input);
      }),
      releaseIdleClaim: Effect.fn("DeviceService.releaseIdleClaim")(function* (claim, idle) {
        if (cached === undefined) return false;
        return yield* cached.releaseIdleClaim(claim, idle);
      }),
    });
  }),
);
