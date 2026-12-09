// @effect-diagnostics anyUnknownInErrorContext:off - Alchemy Worker bindings expose framework-owned requirements.
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import { checkBackups } from "./backupMonitor.ts";
import { ExecutorBackups, executorName } from "./backups.ts";

export class BackupMonitor extends Cloudflare.Worker<BackupMonitor, {}>()(
  "ExecutorBackupMonitor",
) {}

export default BackupMonitor.make(
  Alchemy.Stack.pipe(
    Effect.map(({ stage }) => ({
      name: `${executorName(stage)}-backup-monitor`,
      main: import.meta.filename,
      compatibility: { date: "2026-09-11", flags: ["nodejs_compat"] },
      workersDev: false,
    })),
  ),
  Effect.gen(function* () {
    const { stage } = yield* Alchemy.Stack;
    const backups = yield* ExecutorBackups;
    const bucket = yield* Cloudflare.R2.ReadBucket(backups);
    const httpClient = yield* HttpClient.HttpClient;
    // Required: a monitor with nowhere to send alerts would fail silently.
    const webhookUrl = yield* Config.schema(
      Schema.RedactedFromValue(Schema.Trim.check(Schema.isNonEmpty())),
      "EXECUTOR_BACKUP_ALERT_WEBHOOK_URL",
    );

    // 06:00 UTC, four hours after the nightly backup.
    yield* Cloudflare.Workers.cron("0 6 * * *", () =>
      checkBackups({ bucket, stage, webhookUrl }).pipe(
        // The error's message carries the webhook URL, which is a secret.
        Effect.catchTags({
          HttpClientError: (error) =>
            Effect.logError("Executor backup alert webhook failed", {
              reason: error.reason._tag,
              status: error.response?.status,
            }),
        }),
        Effect.provideService(HttpClient.HttpClient, httpClient),
      ),
    );

    return {};
  }).pipe(
    Effect.provide([
      Cloudflare.R2.ReadBucketBinding,
      Cloudflare.Workers.CronEventSourceLive,
      FetchHttpClient.layer,
    ]),
  ),
);
