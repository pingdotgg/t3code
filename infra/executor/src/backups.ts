import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { protect } from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";

const BACKUP_SECONDS = 30 * 86_400;

export const executorName = (stage: string) => {
  if (stage === "prod") return "executor";
  const slug = stage
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-|-$/g, "");
  if (slug.length === 0) throw new Error("Executor stage must contain a letter or digit");
  return `executor-${slug}`;
};

// Nightly encrypted copy of the data disk. Production refuses replacement or deletion.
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
    locks:
      stage === "prod"
        ? [
            {
              id: "retain",
              enabled: true,
              condition: { type: "Age", maxAgeSeconds: BACKUP_SECONDS },
            },
          ]
        : [],
  }).pipe(protect(stage === "prod"));
});
