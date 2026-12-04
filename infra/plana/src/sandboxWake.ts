// @effect-diagnostics anyUnknownInErrorContext:off - Cloudflare.RpcWorker exposes framework-owned requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as DaytonaV2 from "@alchemy.run/daytona-v2";
import * as DaytonaV2EnvironmentRegistry from "@t3tools/sandbox-core/daytona/DaytonaV2EnvironmentRegistry";
import * as DaytonaV2SandboxPool from "@t3tools/sandbox-core/daytona/DaytonaV2SandboxPool";
import * as DaytonaV2SandboxProvider from "@t3tools/sandbox-core/daytona/DaytonaV2SandboxProvider";
import {
  SandboxWakeWorker,
  layerEnvironmentWakeRpcHandlers,
  makeSandboxWakeHttpEffect,
} from "@t3tools/sandbox-core/wake/SandboxWakeWorker";
import type * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/** Every sandbox this worker wakes lives in the Daytona project the deploy credentials name. */
const PROVIDER_INSTANCE_ID = "plana-daytona";

/**
 * Wakes paused Daytona sandboxes for the relay. The relay binds this Worker with
 * `RELAY_SANDBOX_WAKE_STACK=PlanaSandboxWake` and calls it on every environment connect.
 */
export const layer = SandboxWakeWorker.make(
  {
    main: import.meta.filename,
    compatibility: { date: "2026-09-11", flags: ["nodejs_compat"] },
    // Only the relay's service binding may call this; it resumes sandboxes by environment id.
    workersDev: false,
  },
  Effect.gen(function* () {
    const sandboxes = yield* DaytonaV2.CreateSandbox();
    const runtimeContext: Alchemy.BaseRuntimeContext = yield* Cloudflare.Worker;
    const handlers = layerEnvironmentWakeRpcHandlers.pipe(
      Layer.provide(DaytonaV2EnvironmentRegistry.layer(PROVIDER_INSTANCE_ID)),
      Layer.provide(DaytonaV2SandboxProvider.layer),
      Layer.provide(DaytonaV2SandboxProvider.layerDefaultConfig),
      Layer.provide(DaytonaV2SandboxPool.layerCreateSandbox(sandboxes, runtimeContext)),
    );
    return makeSandboxWakeHttpEffect.pipe(Effect.provide(handlers));
  }).pipe(Effect.provide(DaytonaV2.CreateSandboxHttp)),
);

export default layer;
