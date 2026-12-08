// @effect-diagnostics anyUnknownInErrorContext:off - Cloudflare.RpcWorker exposes framework-owned requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as DaytonaV2 from "@alchemy.run/daytona-v2";
import * as DaytonaV2SandboxBootstrap from "@t3tools/sandbox-core/daytona/DaytonaV2SandboxBootstrap";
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
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import { orgPolicyPath } from "./api.ts";

/** Every sandbox this worker wakes lives in the Daytona project its API key belongs to. */
const PROVIDER_INSTANCE_ID = "plana-daytona";

/** The `DaytonaV2.Image` this stack builds; new sandboxes boot from it. */
export const SANDBOX_IMAGE_ID = "PlanaSandboxImage";

/** Set in a new sandbox's env when set here. Values are never logged. */
const SANDBOX_ENV_NAMES = [
  "T3CODE_CLERK_PUBLISHABLE_KEY",
  "T3CODE_CLERK_JWT_TEMPLATE",
  "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
  "T3CODE_HOSTED_APP_URL",
  "T3CODE_WORKSPACE_MCP_TOKEN",
  // Demo defaults: one shared Claude key, and a tailnet key so the sandbox reaches Executor.
  "ANTHROPIC_API_KEY",
  "PLANA_TAILSCALE_AUTHKEY",
  // The sandbox runs as root; Claude Code allows full-access mode there only with this set.
  "IS_SANDBOX",
] as const;

/**
 * Creates an account's sandbox on sign-in when `PLANA_SANDBOX_PROVISIONING` is `on` and
 * `T3CODE_RELAY_URL` names the relay the sandbox links to. Otherwise the worker only wakes.
 * Every sandbox it creates polls `PLANA_SANDBOX_ORG_ID`'s policy from the PlanaPolicy Worker of
 * this stage, whose URL resolves at runtime.
 */
const makeProvisionerLayer = Effect.gen(function* () {
  const provisioning = yield* Config.option(Config.String("PLANA_SANDBOX_PROVISIONING"));
  const relayUrl = yield* Config.option(Config.NonEmptyString("T3CODE_RELAY_URL"));
  if (Option.getOrUndefined(provisioning) !== "on") {
    return Layer.empty;
  }
  if (Option.isNone(relayUrl)) {
    yield* Effect.logWarning("PLANA_SANDBOX_PROVISIONING is on but T3CODE_RELAY_URL is not set");
    return Layer.empty;
  }
  const orgId = yield* Config.option(Config.NonEmptyString("PLANA_SANDBOX_ORG_ID"));
  // The org's read token from PLANA_POLICY_ORG_TOKENS, never PLANA_POLICY_READ_TOKEN, which
  // reads every org's policy.
  const policyToken = yield* Config.option(Config.Redacted("PLANA_SANDBOX_POLICY_TOKEN"));
  if (Option.isNone(orgId) || Option.isNone(policyToken)) {
    return yield* Effect.die(
      "PLANA_SANDBOX_PROVISIONING is on, so set PLANA_SANDBOX_ORG_ID and PLANA_SANDBOX_POLICY_TOKEN (that org's read token from PLANA_POLICY_ORG_TOKENS); without them new sandboxes would run unmanaged",
    );
  }
  // Read when a request builds the provisioner: the plan phase has no deployed URL or name to give.
  const policyApiUrl = yield* (yield* Cloudflare.Worker.ref("PlanaPolicyApi", {
    stack: "PlanaPolicy",
  })).url;
  const imageName = yield* (yield* DaytonaV2.Image.ref(SANDBOX_IMAGE_ID)).name;
  const env: Record<string, string> = {
    T3CODE_POLICY_TOKEN: Redacted.value(policyToken.value),
  };
  for (const name of SANDBOX_ENV_NAMES) {
    const value = yield* Config.option(Config.Redacted(name));
    if (Option.isSome(value)) {
      env[name] = Redacted.value(value.value);
    }
  }
  return Layer.unwrap(
    Effect.gen(function* () {
      const baseUrl = yield* policyApiUrl;
      const image = yield* imageName;
      if (baseUrl === undefined) {
        return yield* Effect.die(
          "The PlanaPolicy Worker of this stage has no URL; deploy PlanaPolicy first",
        );
      }
      return DaytonaV2SandboxBootstrap.layerProvisioner({
        providerInstanceId: PROVIDER_INSTANCE_ID,
        orgId: orgId.value,
        relayUrl: relayUrl.value,
        env: {
          ...env,
          T3CODE_POLICY_URL: new URL(orgPolicyPath(orgId.value), baseUrl).href,
        },
        image,
      });
    }),
  ).pipe(Layer.provide(DaytonaV2SandboxBootstrap.layer));
});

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
    // A key held as a secret rather than one Alchemy mints, so deploys need no Daytona user session.
    const apiKey = yield* Config.Redacted("DAYTONA_SANDBOX_WAKE_API_KEY");
    const sandboxes = yield* DaytonaV2.CreateSandbox({ apiKey });
    const runtimeContext: Alchemy.BaseRuntimeContext = yield* Cloudflare.Worker;
    const provisioner = yield* makeProvisionerLayer;
    const handlers = layerEnvironmentWakeRpcHandlers.pipe(
      Layer.provide(provisioner),
      Layer.provide(DaytonaV2EnvironmentRegistry.layer(PROVIDER_INSTANCE_ID)),
      Layer.provide(DaytonaV2SandboxProvider.layer),
      // Lookup (2 s) plus this wake fit the relay's 14 s wake deadline, which with its 10 s
      // credential mint stays inside the client's 25 s connect deadline. A slow resume then
      // reaches the client as a wake timeout.
      Layer.provide(DaytonaV2SandboxProvider.layerConfig({ defaultWakeTimeoutMs: 11_000 })),
      Layer.provide(DaytonaV2SandboxPool.layerCreateSandbox(sandboxes, runtimeContext)),
    );
    return makeSandboxWakeHttpEffect.pipe(Effect.provide(handlers));
  }).pipe(Effect.provide(DaytonaV2.CreateSandboxHttp)),
);

export default layer;
