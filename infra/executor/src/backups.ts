import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { retain } from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";

export const BACKUP_DAYS = 30;
export const BACKUP_LOCK_SECONDS = BACKUP_DAYS * 86_400;
export const BACKUP_OBJECT_PREFIX = "executor-";
export const BACKUP_OBJECT_SUFFIX = ".tar.zst.age";
const BACKUP_MAX_AGE_HOURS = 26;
export const BACKUP_MAX_AGE_MS = BACKUP_MAX_AGE_HOURS * 60 * 60 * 1000;
// Backups run at 02:00 UTC. Checking at 06:00 UTC catches a missed run once the previous archive
// exceeds 26 hours old without repeating alerts every hour.
export const BACKUP_MONITOR_CRON = "0 6 * * *";

export const executorName = (stage: string): string =>
  stage === "prod" ? "executor" : `executor-${stage}`;

export const backupBucketProps = (stage: string): Cloudflare.R2.BucketProps => ({
  name: `${executorName(stage)}-backups`,
  jurisdiction: "eu",
  lifecycleRules: [
    {
      id: "expire",
      deleteObjectsTransition: { condition: { type: "Age", maxAge: BACKUP_DAYS * 86_400 } },
      abortMultipartUploadsTransition: { condition: { type: "Age", maxAge: 86_400 } },
    },
  ],
  // Prevents a compromised upload token from deleting or overwriting recent backups.
  locks: [
    {
      id: "retain",
      enabled: true,
      condition: { type: "Age", maxAgeSeconds: BACKUP_LOCK_SECONDS },
    },
  ],
});

// Nightly encrypted copy of the data disk, off the server. Kept if the stack is destroyed.
export const ExecutorBackups = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  return yield* Cloudflare.R2.Bucket("ExecutorBackups", backupBucketProps(stage)).pipe(retain());
});
