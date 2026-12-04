// @effect-diagnostics anyUnknownInErrorContext:off - Cloudflare.RpcWorker exposes framework-owned requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import type * as DaytonaV2 from "@alchemy.run/daytona-v2";
import { makeSandboxClient } from "@alchemy.run/daytona-v2/SandboxClient";
import { fromApiKey } from "@distilled.cloud/daytona-v2/Credentials";
import * as sandboxes from "@distilled.cloud/daytona-v2/sandboxes";
import * as DaytonaV2EnvironmentRegistry from "@t3tools/sandbox-core/daytona/DaytonaV2EnvironmentRegistry";
import * as DaytonaV2SandboxPool from "@t3tools/sandbox-core/daytona/DaytonaV2SandboxPool";
import * as DaytonaV2SandboxProvider from "@t3tools/sandbox-core/daytona/DaytonaV2SandboxProvider";
import {
  SandboxWakeWorker,
  layerEnvironmentWakeRpcHandlers,
  makeSandboxWakeHttpEffect,
} from "@t3tools/sandbox-core/wake/SandboxWakeWorker";
import type * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import type * as Redacted from "effect/Redacted";

/** Every sandbox this worker wakes lives in the Daytona project its API key belongs to. */
const PROVIDER_INSTANCE_ID = "plana-daytona";

const GONE_STATUSES = new Set(["deleted", "deleting", "lost"]);

/**
 * The slice of `DaytonaV2.CreateSandboxClient` that waking needs, over a project API key.
 * Alchemy's `DaytonaV2.CreateSandbox` binding would mint its own key, which needs a Daytona
 * user session at deploy time; a project key held as a Worker secret avoids that.
 */
const makeWakeClient = (apiKey: Redacted.Redacted<string>) => {
  const credentials = Layer.mergeAll(Layer.orDie(fromApiKey({ apiKey })), FetchHttpClient.layer);
  const authorize = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provide(credentials));
  const unsupported = (operation: string) => () =>
    Effect.die(new Error(`The sandbox wake client does not ${operation}`));
  const client = {
    get: (sandboxId: string) =>
      authorize(sandboxes.getSandbox({ sandbox_id: sandboxId })).pipe(
        Effect.map((sandbox) =>
          GONE_STATUSES.has(sandbox.status)
            ? undefined
            : makeSandboxClient(
                {
                  id: sandbox.id,
                  name: sandbox.name,
                  regionId: sandbox.region_id,
                  toolboxProxyUrl: sandbox.toolbox_proxy_url ?? null,
                },
                authorize,
              ),
        ),
        Effect.catchTags({ NotFound: () => Effect.undefined }),
      ),
    search: (input?: DaytonaV2.SearchSandboxesInput) =>
      authorize(
        sandboxes.searchSandboxes({
          ...input,
          labels: input?.labels ? JSON.stringify(input.labels) : undefined,
        }),
      ),
    create: unsupported("create sandboxes"),
    createMacos: unsupported("create sandboxes"),
    createFromSnapshot: unsupported("create sandboxes"),
    list: unsupported("list sandboxes"),
    waitMany: unsupported("wait on sandboxes"),
    connectEvents: unsupported("stream sandbox events"),
    delete: unsupported("delete sandboxes"),
  };
  return client as unknown as DaytonaV2.CreateSandboxClient;
};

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
    const apiKey = yield* Config.Redacted("DAYTONA_V2_API_KEY");
    const runtimeContext: Alchemy.BaseRuntimeContext = yield* Cloudflare.Worker;
    const handlers = layerEnvironmentWakeRpcHandlers.pipe(
      Layer.provide(DaytonaV2EnvironmentRegistry.layer(PROVIDER_INSTANCE_ID)),
      Layer.provide(DaytonaV2SandboxProvider.layer),
      Layer.provide(DaytonaV2SandboxProvider.layerDefaultConfig),
      Layer.provide(
        DaytonaV2SandboxPool.layerCreateSandbox(makeWakeClient(apiKey), runtimeContext),
      ),
    );
    return makeSandboxWakeHttpEffect.pipe(Effect.provide(handlers));
  }),
);

export default layer;
