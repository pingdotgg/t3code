import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { retain } from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";

const BACKUP_SECONDS = 30 * 86_400;

export const executorName = (stage: string) =>
  stage === "prod" ? "executor" : `executor-${stage.toLowerCase().replaceAll(/[^a-z0-9-]/g, "-")}`;

// Nightly encrypted copy of the data disk, off the server. Kept if the stack is destroyed.
export const ExecutorBackups = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  return yield* Cloudflare.R2.Bucket("ExecutorBackups", {
    name: `${executorName(stage)}-backups`,
    jurisdiction: "eu",
    lifecycleRules: [
      {
        id: "expire",
        deleteObjectsTransition: { condition: { type: "Age", maxAge: BACKUP_SECONDS } },
      },
    ],
    // Prevents a compromised upload token from deleting or overwriting recent backups.
    locks: [
      { id: "retain", enabled: true, condition: { type: "Age", maxAgeSeconds: BACKUP_SECONDS } },
    ],
  }).pipe(retain());
});
