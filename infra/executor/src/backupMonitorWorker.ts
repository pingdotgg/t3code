// @effect-diagnostics anyUnknownInErrorContext:off - Alchemy Worker bindings expose framework-owned requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { checkBackupFreshness } from "./backupMonitor.ts";
import { BACKUP_MONITOR_CRON, ExecutorBackups, executorName } from "./backups.ts";

export class BackupMonitor extends Cloudflare.Worker<BackupMonitor, {}>()(
  "ExecutorBackupMonitor",
) {}

export default BackupMonitor.make(
  Alchemy.Stack.pipe(
    Effect.map(({ stage }) => {
      const name = executorName(stage);
      return {
        name: `${name}-backup-monitor`,
        main: import.meta.filename,
        compatibility: { date: "2026-09-11", flags: ["nodejs_compat"] },
        workersDev: false,
        env: {
          EXECUTOR_STAGE: stage,
          EXECUTOR_BACKUP_BUCKET: `${name}-backups`,
        },
      };
    }),
  ),
  Effect.gen(function* () {
    const bucket = yield* Cloudflare.R2.ReadBucket(yield* ExecutorBackups);
    const stage = yield* Config.String("EXECUTOR_STAGE");
    const bucketName = yield* Config.String("EXECUTOR_BACKUP_BUCKET");
    const webhookUrl = Option.filter(
      yield* Config.option(Config.Redacted("EXECUTOR_BACKUP_ALERT_WEBHOOK_URL")),
      (value) => Redacted.value(value).trim().length > 0,
    );

    yield* Cloudflare.Workers.cron(BACKUP_MONITOR_CRON, () =>
      checkBackupFreshness({
        bucket,
        bucketName,
        stage,
        webhookUrl,
      }).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.catchTags({
          BackupAlertWebhookError: (error) =>
            Effect.logError("Executor backup alert webhook delivery failed", {
              bucket: bucketName,
              stage,
              status: error.status,
            }),
        }),
      ),
    );

    return {};
  }).pipe(
    Effect.provide([Cloudflare.R2.ReadBucketBinding, Cloudflare.Workers.CronEventSourceLive]),
  ),
);
