// @effect-diagnostics anyUnknownInErrorContext:off - Alchemy provider helpers expose framework-owned any requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Daytona from "@alchemy.run/daytona";
import { SandboxWakeWorker } from "@t3tools/sandbox-core/wake/SandboxWakeWorker";
import * as Alchemy from "alchemy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SandboxBackup from "./src/sandboxBackup.ts";
import { PlanaSandboxImage } from "./src/sandboxImage.ts";
import { planaStackSecrets } from "./src/stackSecrets.ts";
import * as SandboxWake from "./src/sandboxWake.ts";

// Separate from PlanaPolicy so the relay can wake sandboxes without deploying the policy service.
export default Alchemy.Stack(
  "PlanaSandboxWake",
  {
    providers: Daytona.providers().pipe(Layer.provideMerge(Cloudflare.providers())),
    state: Cloudflare.state(),
    secrets: planaStackSecrets("/sandbox-wake"),
  },
  Effect.gen(function* () {
    // Superseded images are kept, since Daytona refuses to delete an image a sandbox boots from.
    const image = yield* PlanaSandboxImage.pipe(RemovalPolicy.retain());
    const backups = yield* SandboxBackup.PlanaSandboxBackups;
    const backupApi = yield* SandboxBackup.SandboxBackupApi;
    const worker = yield* SandboxWakeWorker;
    return {
      workerName: worker.workerName,
      imageName: image.name,
      backupBucket: backups.bucketName,
      backupApiUrl: backupApi.url,
    };
  }).pipe(Effect.provide(Layer.mergeAll(SandboxWake.layer, SandboxBackup.layer))),
);
