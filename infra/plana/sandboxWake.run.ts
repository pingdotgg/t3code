// @effect-diagnostics anyUnknownInErrorContext:off - Alchemy provider helpers expose framework-owned any requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as DaytonaV2 from "@alchemy.run/daytona-v2";
import * as Infisical from "@alchemy.run/infisical";
import { planaSandboxImageBuildArgs } from "@t3tools/sandbox-core/bootstrap/sandboxImage";
import { DAYTONA_V2_DEFAULT_REGION } from "@t3tools/sandbox-core/daytona/DaytonaV2SandboxProvider";
import { SandboxWakeWorker } from "@t3tools/sandbox-core/wake/SandboxWakeWorker";
import * as Alchemy from "alchemy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Secrets from "alchemy/Secrets";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SandboxWake from "./src/sandboxWake.ts";

// Separate from PlanaPolicy so the relay can wake sandboxes without deploying the policy service.
export default Alchemy.Stack(
  "PlanaSandboxWake",
  {
    providers: DaytonaV2.providers().pipe(Layer.provideMerge(Cloudflare.providers())),
    state: Cloudflare.state(),
    secrets: [
      Infisical.Secrets(({ stage }) => ({
        project: "plana-policy-d-yib",
        environment: stage === "prod" ? "prod" : stage === "staging" ? "staging" : "dev",
        path: "/sandbox-wake",
      })),
      Secrets.DotEnv(),
    ],
  },
  Effect.gen(function* () {
    // Its context holds `t3` from this checkout: run `scripts/pack-sandbox-t3.ts` first.
    // Superseded images are kept, since Daytona refuses to delete an image a sandbox boots from.
    const image = yield* DaytonaV2.Image(SandboxWake.SANDBOX_IMAGE_ID, {
      context: `${import.meta.dirname}/sandbox-image`,
      build: { args: planaSandboxImageBuildArgs() },
      regionId: DAYTONA_V2_DEFAULT_REGION,
    }).pipe(RemovalPolicy.retain());
    const worker = yield* SandboxWakeWorker;
    return { workerName: worker.workerName, imageName: image.name };
  }).pipe(Effect.provide(SandboxWake.layer)),
);
