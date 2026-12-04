// @effect-diagnostics anyUnknownInErrorContext:off - Alchemy provider helpers expose framework-owned any requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as DaytonaV2 from "@alchemy.run/daytona-v2";
import { SandboxWakeWorker } from "@t3tools/sandbox-core/wake/SandboxWakeWorker";
import * as Alchemy from "alchemy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SandboxWake from "./src/sandboxWake.ts";

// Separate from PlanaPolicy so the relay can wake sandboxes without deploying the policy service.
export default Alchemy.Stack(
  "PlanaSandboxWake",
  {
    // Deploying mints the Worker's least-privilege Daytona key, which needs a Daytona v2 user
    // session: set DAYTONA_JWT_TOKEN and DAYTONA_PROJECT_ID, not a project API key.
    providers: DaytonaV2.providers().pipe(Layer.provideMerge(Cloudflare.providers())),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const worker = yield* SandboxWakeWorker;
    return { workerName: worker.workerName };
  }).pipe(Effect.provide(SandboxWake.layer)),
);
