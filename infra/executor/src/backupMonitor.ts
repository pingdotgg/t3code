import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { BACKUP_MAX_AGE_MS, BACKUP_OBJECT_PREFIX, BACKUP_OBJECT_SUFFIX } from "./backups.ts";

export interface BackupObjectSummary {
  readonly key: string;
  readonly size: number;
  readonly uploaded: Date;
}

export interface BackupBucketListPage {
  readonly objects: ReadonlyArray<BackupObjectSummary>;
  readonly truncated: boolean;
  readonly cursor?: string | undefined;
}

export interface BackupBucketReader<E, R = never> {
  readonly list: (options?: {
    readonly prefix?: string;
    readonly cursor?: string;
  }) => Effect.Effect<BackupBucketListPage, E, R>;
}

export type BackupFreshnessResult =
  | {
      readonly status: "fresh";
      readonly newest: BackupObjectSummary;
      readonly ageMs: number;
      readonly maxAgeMs: number;
    }
  | {
      readonly status: "stale";
      readonly newest: BackupObjectSummary;
      readonly ageMs: number;
      readonly maxAgeMs: number;
    }
  | {
      readonly status: "missing";
      readonly maxAgeMs: number;
    };

export type BackupAlertOutcome =
  | Exclude<BackupFreshnessResult, { readonly status: "fresh" }>
  | { readonly status: "error"; readonly maxAgeMs: number };

export class BackupAlertWebhookError extends Schema.TaggedError<
  BackupAlertWebhookError,
  { readonly brand: unique symbol }
>()("BackupAlertWebhookError", {
  status: Schema.optional(Schema.Number),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return this.status === undefined
      ? "Failed to deliver executor backup alert webhook."
      : `Executor backup alert webhook returned HTTP ${this.status}.`;
  }
}

const isBackupArchive = (object: BackupObjectSummary): boolean =>
  object.key.startsWith(BACKUP_OBJECT_PREFIX) &&
  object.key.endsWith(BACKUP_OBJECT_SUFFIX) &&
  object.size > 0;

export const evaluateBackupFreshness = (
  objects: ReadonlyArray<BackupObjectSummary>,
  nowMs: number,
  maxAgeMs: number = BACKUP_MAX_AGE_MS,
): BackupFreshnessResult => {
  let newest: BackupObjectSummary | undefined;
  for (const candidate of objects) {
    if (!isBackupArchive(candidate)) continue;
    if (newest === undefined || candidate.uploaded.getTime() > newest.uploaded.getTime()) {
      newest = candidate;
    }
  }
  if (newest === undefined) {
    return { status: "missing", maxAgeMs };
  }
  const ageMs = Math.max(0, nowMs - newest.uploaded.getTime());
  return ageMs > maxAgeMs
    ? { status: "stale", newest, ageMs, maxAgeMs }
    : { status: "fresh", newest, ageMs, maxAgeMs };
};

const formatHours = (ms: number): string => (ms / (60 * 60 * 1000)).toFixed(1);

export const formatBackupAlert = (input: {
  readonly bucket: string;
  readonly stage: string;
  readonly outcome: BackupAlertOutcome;
}): string => {
  const prefix = `[${input.stage}] Executor backup alert (${input.bucket})`;
  const maxHours = formatHours(input.outcome.maxAgeMs);
  if (input.outcome.status === "missing") {
    return `${prefix}: no valid ${BACKUP_OBJECT_PREFIX}*${BACKUP_OBJECT_SUFFIX} archive found in bucket (expected a backup within ${maxHours}h). Check \`journalctl -u executor-backup\`.`;
  }
  if (input.outcome.status === "error") {
    return `${prefix}: failed to list bucket to verify backup freshness. Check Cloudflare Worker logs and R2 bucket access.`;
  }
  const ageHours = formatHours(input.outcome.ageMs);
  return `${prefix}: newest backup ${input.outcome.newest.key} (${input.outcome.newest.size} bytes) was uploaded at ${input.outcome.newest.uploaded.toISOString()} (${ageHours}h ago, limit ${maxHours}h). Check \`journalctl -u executor-backup\`.`;
};

export const webhookPayloadForUrl = (
  webhookUrl: string,
  input: {
    readonly bucket: string;
    readonly stage: string;
    readonly outcome: BackupAlertOutcome;
    readonly message: string;
  },
): Record<string, unknown> => {
  let hostname = "";
  let pathname = "";
  try {
    const parsed = new URL(webhookUrl);
    hostname = parsed.hostname.toLowerCase();
    pathname = parsed.pathname.toLowerCase();
  } catch {
    // Non-URL strings still fall through to the generic payload shape.
  }
  if (hostname === "hooks.slack.com" || hostname.endsWith(".slack.com")) {
    return { text: input.message };
  }
  if (
    (hostname === "discord.com" || hostname === "discordapp.com") &&
    !pathname.endsWith("/slack")
  ) {
    return { content: input.message };
  }
  return {
    text: input.message,
    status: input.outcome.status,
    stage: input.stage,
    bucket: input.bucket,
    maxAgeHours: Number(formatHours(input.outcome.maxAgeMs)),
    ...(input.outcome.status === "stale"
      ? {
          newestKey: input.outcome.newest.key,
          uploadedAt: input.outcome.newest.uploaded.toISOString(),
          sizeBytes: input.outcome.newest.size,
          ageHours: Number(formatHours(input.outcome.ageMs)),
        }
      : {}),
  };
};

const listAllBackupObjects = Effect.fn("ExecutorBackupMonitor.listObjects")(function* <E, R>(
  bucket: BackupBucketReader<E, R>,
) {
  const objects: Array<BackupObjectSummary> = [];
  let cursor: string | undefined;
  for (;;) {
    const page = yield* bucket.list({
      prefix: BACKUP_OBJECT_PREFIX,
      ...(cursor === undefined ? {} : { cursor }),
    });
    objects.push(...page.objects);
    if (!page.truncated || page.cursor === undefined) {
      return objects;
    }
    cursor = page.cursor;
  }
});

const isRetryableWebhookError = (error: BackupAlertWebhookError): boolean =>
  error.status === undefined || error.status === 429 || error.status >= 500;

const sendBackupAlert = Effect.fn("ExecutorBackupMonitor.sendAlert")(function* (input: {
  readonly webhookUrl: Redacted.Redacted<string>;
  readonly bucket: string;
  readonly stage: string;
  readonly outcome: BackupAlertOutcome;
  readonly retrySchedule?: Schedule.Schedule<unknown, BackupAlertWebhookError>;
}) {
  const client = yield* HttpClient.HttpClient;
  const rawUrl = Redacted.value(input.webhookUrl).trim();
  const message = formatBackupAlert(input);
  const payload = webhookPayloadForUrl(rawUrl, { ...input, message });
  const request = HttpClientRequest.post(rawUrl).pipe(HttpClientRequest.bodyJsonUnsafe(payload));

  const attempt = client.execute(request).pipe(
    Effect.mapError((cause) => new BackupAlertWebhookError({ cause })),
    Effect.flatMap((response) =>
      HttpClientResponse.filterStatusOk(response).pipe(
        Effect.asVoid,
        Effect.mapError((cause) => new BackupAlertWebhookError({ status: response.status, cause })),
      ),
    ),
  );

  yield* attempt.pipe(
    Effect.retry({
      schedule: input.retrySchedule ?? Schedule.exponential("500 millis"),
      times: 2,
      while: isRetryableWebhookError,
    }),
  );
});

export const checkBackupFreshness = Effect.fn("ExecutorBackupMonitor.checkFreshness")(function* <
  E,
  R,
>(input: {
  readonly bucket: BackupBucketReader<E, R>;
  readonly bucketName: string;
  readonly stage: string;
  readonly webhookUrl: Option.Option<Redacted.Redacted<string>>;
  readonly maxAgeMs?: number;
  readonly retrySchedule?: Schedule.Schedule<unknown, BackupAlertWebhookError>;
}) {
  const maxAgeMs = input.maxAgeMs ?? BACKUP_MAX_AGE_MS;
  const listed = yield* listAllBackupObjects(input.bucket).pipe(Effect.result);

  if (Result.isFailure(listed)) {
    const outcome: BackupAlertOutcome = { status: "error", maxAgeMs };
    yield* Effect.logError("Failed to list executor backup bucket", {
      bucket: input.bucketName,
      stage: input.stage,
    });
    if (Option.isSome(input.webhookUrl)) {
      yield* sendBackupAlert({
        webhookUrl: input.webhookUrl.value,
        bucket: input.bucketName,
        stage: input.stage,
        outcome,
        ...(input.retrySchedule === undefined ? {} : { retrySchedule: input.retrySchedule }),
      });
    } else {
      yield* Effect.logWarning(
        "EXECUTOR_BACKUP_ALERT_WEBHOOK_URL is not set; backup check error alert not sent",
        { bucket: input.bucketName, stage: input.stage },
      );
    }
    return outcome;
  }

  const nowMs = yield* Clock.currentTimeMillis;
  const result = evaluateBackupFreshness(listed.success, nowMs, maxAgeMs);

  if (result.status === "fresh") {
    yield* Effect.logInfo("Executor backup is fresh", {
      bucket: input.bucketName,
      stage: input.stage,
      newestKey: result.newest.key,
      uploadedAt: result.newest.uploaded.toISOString(),
      sizeBytes: result.newest.size,
      ageHours: Number(formatHours(result.ageMs)),
    });
    return result;
  }

  yield* Effect.logError(
    formatBackupAlert({ bucket: input.bucketName, stage: input.stage, outcome: result }),
    {
      bucket: input.bucketName,
      stage: input.stage,
      status: result.status,
      ...(result.status === "stale"
        ? {
            newestKey: result.newest.key,
            uploadedAt: result.newest.uploaded.toISOString(),
            sizeBytes: result.newest.size,
            ageHours: Number(formatHours(result.ageMs)),
          }
        : {}),
    },
  );

  if (Option.isSome(input.webhookUrl)) {
    yield* sendBackupAlert({
      webhookUrl: input.webhookUrl.value,
      bucket: input.bucketName,
      stage: input.stage,
      outcome: result,
      ...(input.retrySchedule === undefined ? {} : { retrySchedule: input.retrySchedule }),
    });
  } else {
    yield* Effect.logWarning(
      "EXECUTOR_BACKUP_ALERT_WEBHOOK_URL is not set; stale backup alert not sent",
      { bucket: input.bucketName, stage: input.stage, status: result.status },
    );
  }

  return result;
});
