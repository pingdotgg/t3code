import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import {
  checkBackupFreshness,
  evaluateBackupFreshness,
  formatBackupAlert,
  webhookPayloadForUrl,
  type BackupBucketListPage,
  type BackupBucketReader,
  type BackupObjectSummary,
} from "./backupMonitor.ts";
import {
  BACKUP_DAYS,
  BACKUP_LOCK_SECONDS,
  BACKUP_MAX_AGE_MS,
  backupBucketProps,
} from "./backups.ts";

const HOUR_MS = 60 * 60 * 1000;
const BASE_TIME_MS = Date.UTC(2026, 11, 8, 6, 0, 0);

class FakeR2ListError extends Schema.TaggedError<
  FakeR2ListError,
  { readonly brand: unique symbol }
>()("FakeR2ListError", {}) {}

const utcDate = (ms: number): Date => DateTime.toDateUtc(DateTime.makeUnsafe(ms));

const makeObject = (key: string, uploadedAtMs: number, size = 1024): BackupObjectSummary => ({
  key,
  size,
  uploaded: utcDate(uploadedAtMs),
});

interface RecordedWebhookCall {
  readonly url: string;
  readonly body: unknown;
}

const makeFakeHttpClient = (respond: (call: RecordedWebhookCall, attempt: number) => Response) => {
  const calls: Array<RecordedWebhookCall> = [];
  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        const rawBody =
          request.body._tag === "Uint8Array"
            ? new TextDecoder().decode(request.body.body)
            : undefined;
        const call: RecordedWebhookCall = {
          url: request.url,
          body: rawBody === undefined ? undefined : JSON.parse(rawBody),
        };
        calls.push(call);
        return HttpClientResponse.fromWeb(request, respond(call, calls.length));
      }),
    ),
  );
  return { calls, layer };
};

describe("backupBucketProps", () => {
  it("configures a 30-day R2 object lock alongside 30-day expiry in EU", () => {
    const prod = backupBucketProps("prod");
    expect(prod.name).toBe("executor-backups");
    expect(prod.jurisdiction).toBe("eu");
    expect(prod.locks).toEqual([
      {
        id: "retain",
        enabled: true,
        condition: { type: "Age", maxAgeSeconds: BACKUP_DAYS * 86_400 },
      },
    ]);
    expect(BACKUP_LOCK_SECONDS).toBe(2_592_000);
    expect(prod.lifecycleRules).toEqual([
      {
        id: "expire",
        deleteObjectsTransition: { condition: { type: "Age", maxAge: BACKUP_DAYS * 86_400 } },
        abortMultipartUploadsTransition: { condition: { type: "Age", maxAge: 86_400 } },
      },
    ]);
    expect(backupBucketProps("dev").name).toBe("executor-dev-backups");
  });
});

describe("evaluateBackupFreshness", () => {
  it("returns fresh when the newest valid archive is within 26 hours", () => {
    const result = evaluateBackupFreshness(
      [
        makeObject("executor-20261206T020000Z.tar.zst.age", BASE_TIME_MS - 52 * HOUR_MS, 2048),
        makeObject("executor-20261208T020000Z.tar.zst.age", BASE_TIME_MS - 4 * HOUR_MS, 4096),
        makeObject("executor-20261207T020000Z.tar.zst.age", BASE_TIME_MS - 28 * HOUR_MS, 3072),
      ],
      BASE_TIME_MS,
    );
    expect(result.status).toBe("fresh");
    if (result.status !== "fresh") return;
    expect(result.newest.key).toBe("executor-20261208T020000Z.tar.zst.age");
    expect(result.ageMs).toBe(4 * HOUR_MS);
  });

  it("treats the exact 26-hour boundary as fresh and anything older as stale", () => {
    const exact = evaluateBackupFreshness(
      [makeObject("executor-20261207T040000Z.tar.zst.age", BASE_TIME_MS - BACKUP_MAX_AGE_MS)],
      BASE_TIME_MS,
    );
    expect(exact.status).toBe("fresh");

    const stale = evaluateBackupFreshness(
      [makeObject("executor-20261207T035959Z.tar.zst.age", BASE_TIME_MS - BACKUP_MAX_AGE_MS - 1)],
      BASE_TIME_MS,
    );
    expect(stale.status).toBe("stale");
  });

  it("ignores empty objects and non-archive keys", () => {
    const result = evaluateBackupFreshness(
      [
        makeObject("executor-20261208T020000Z.tar.zst.age", BASE_TIME_MS - HOUR_MS, 0),
        makeObject("executor-20261208T020000Z.tmp", BASE_TIME_MS - HOUR_MS, 5000),
        makeObject("notes.txt", BASE_TIME_MS - HOUR_MS, 5000),
      ],
      BASE_TIME_MS,
    );
    expect(result).toEqual({ status: "missing", maxAgeMs: BACKUP_MAX_AGE_MS });
  });
});

describe("webhookPayloadForUrl", () => {
  const outcome = {
    status: "stale" as const,
    newest: makeObject("executor-20261206T020000Z.tar.zst.age", BASE_TIME_MS - 28 * HOUR_MS, 8192),
    ageMs: 28 * HOUR_MS,
    maxAgeMs: BACKUP_MAX_AGE_MS,
  };
  const message = formatBackupAlert({
    bucket: "executor-backups",
    stage: "prod",
    outcome,
  });

  it("formats Slack, Discord, and generic webhook payloads", () => {
    expect(
      webhookPayloadForUrl("https://hooks.slack.com/services/T00/B00/secret", {
        bucket: "executor-backups",
        stage: "prod",
        outcome,
        message,
      }),
    ).toEqual({ text: message });

    expect(
      webhookPayloadForUrl("https://discord.com/api/webhooks/123/secret", {
        bucket: "executor-backups",
        stage: "prod",
        outcome,
        message,
      }),
    ).toEqual({ content: message });

    expect(
      webhookPayloadForUrl("https://alerts.example.test/webhook", {
        bucket: "executor-backups",
        stage: "prod",
        outcome,
        message,
      }),
    ).toEqual({
      text: message,
      status: "stale",
      stage: "prod",
      bucket: "executor-backups",
      maxAgeHours: 26,
      newestKey: "executor-20261206T020000Z.tar.zst.age",
      uploadedAt: utcDate(BASE_TIME_MS - 28 * HOUR_MS).toISOString(),
      sizeBytes: 8192,
      ageHours: 28,
    });
  });
});

describe("checkBackupFreshness", () => {
  it.effect(
    "paginates all R2 list pages and stays quiet when a fresh backup is on a later page",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(BASE_TIME_MS);
        const cursorsSeen: Array<string | undefined> = [];
        const bucket: BackupBucketReader<never> = {
          list: (options) =>
            Effect.sync((): BackupBucketListPage => {
              cursorsSeen.push(options?.cursor);
              if (options?.cursor === undefined) {
                return {
                  objects: [
                    makeObject(
                      "executor-20261206T020000Z.tar.zst.age",
                      BASE_TIME_MS - 52 * HOUR_MS,
                    ),
                  ],
                  truncated: true,
                  cursor: "page-2",
                };
              }
              return {
                objects: [
                  makeObject("executor-20261208T020000Z.tar.zst.age", BASE_TIME_MS - 4 * HOUR_MS),
                ],
                truncated: false,
              };
            }),
        };
        const http = makeFakeHttpClient(() => new Response("ok", { status: 200 }));

        const result = yield* checkBackupFreshness({
          bucket,
          bucketName: "executor-backups",
          stage: "prod",
          webhookUrl: Option.some(Redacted.make("https://hooks.slack.com/services/T00/B00/secret")),
          retrySchedule: Schedule.recurs(2),
        }).pipe(Effect.provide(http.layer));

        expect(cursorsSeen).toEqual([undefined, "page-2"]);
        expect(result.status).toBe("fresh");
        expect(http.calls).toHaveLength(0);
      }),
  );

  it.effect("alerts via webhook when the newest backup is stale", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(BASE_TIME_MS);
      const bucket: BackupBucketReader<never> = {
        list: () =>
          Effect.succeed({
            objects: [
              makeObject(
                "executor-20261207T020000Z.tar.zst.age",
                BASE_TIME_MS - 28 * HOUR_MS,
                2048,
              ),
            ],
            truncated: false,
          }),
      };
      const http = makeFakeHttpClient(() => new Response("ok", { status: 200 }));

      const result = yield* checkBackupFreshness({
        bucket,
        bucketName: "executor-backups",
        stage: "prod",
        webhookUrl: Option.some(Redacted.make("https://hooks.slack.com/services/T00/B00/secret")),
        retrySchedule: Schedule.recurs(2),
      }).pipe(Effect.provide(http.layer));

      expect(result.status).toBe("stale");
      expect(http.calls).toHaveLength(1);
      expect(http.calls[0]?.body).toEqual({
        text: expect.stringContaining("executor-20261207T020000Z.tar.zst.age"),
      });
    }),
  );

  it.effect("alerts via webhook when no backup archive exists or listing fails", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(BASE_TIME_MS);
      const emptyBucket: BackupBucketReader<never> = {
        list: () => Effect.succeed({ objects: [], truncated: false }),
      };
      const failingBucket: BackupBucketReader<FakeR2ListError> = {
        list: () => Effect.fail(new FakeR2ListError()),
      };
      const http = makeFakeHttpClient(() => new Response("ok", { status: 200 }));
      const webhookUrl = Option.some(Redacted.make("https://alerts.example.test/hook"));

      const missing = yield* checkBackupFreshness({
        bucket: emptyBucket,
        bucketName: "executor-backups",
        stage: "prod",
        webhookUrl,
        retrySchedule: Schedule.recurs(2),
      }).pipe(Effect.provide(http.layer));

      const errored = yield* checkBackupFreshness({
        bucket: failingBucket,
        bucketName: "executor-backups",
        stage: "prod",
        webhookUrl,
        retrySchedule: Schedule.recurs(2),
      }).pipe(Effect.provide(http.layer));

      expect(missing.status).toBe("missing");
      expect(errored.status).toBe("error");
      expect(http.calls).toHaveLength(2);
      expect(http.calls[0]?.body).toMatchObject({ status: "missing", bucket: "executor-backups" });
      expect(http.calls[1]?.body).toMatchObject({ status: "error", bucket: "executor-backups" });
    }),
  );

  it.effect("retries transient 5xx webhook failures and does not retry 4xx failures", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(BASE_TIME_MS);
      const emptyBucket: BackupBucketReader<never> = {
        list: () => Effect.succeed({ objects: [], truncated: false }),
      };
      const webhookUrl = Option.some(
        Redacted.make("https://hooks.slack.com/services/T00/B00/secret"),
      );

      const flaky = makeFakeHttpClient((_call, attempt) =>
        attempt === 1
          ? new Response("temporary", { status: 503 })
          : new Response("ok", { status: 200 }),
      );
      yield* checkBackupFreshness({
        bucket: emptyBucket,
        bucketName: "executor-backups",
        stage: "prod",
        webhookUrl,
        retrySchedule: Schedule.recurs(2),
      }).pipe(Effect.provide(flaky.layer));
      expect(flaky.calls).toHaveLength(2);

      const rejected = makeFakeHttpClient(() => new Response("bad request", { status: 400 }));
      const failure = yield* checkBackupFreshness({
        bucket: emptyBucket,
        bucketName: "executor-backups",
        stage: "prod",
        webhookUrl,
        retrySchedule: Schedule.recurs(2),
      }).pipe(Effect.provide(rejected.layer), Effect.flip);

      expect(rejected.calls).toHaveLength(1);
      expect(failure._tag).toBe("BackupAlertWebhookError");
      expect(failure.status).toBe(400);
      expect(failure.message).not.toContain("secret");
    }),
  );

  it.effect("succeeds without sending HTTP requests when no webhook URL is configured", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(BASE_TIME_MS);
      const emptyBucket: BackupBucketReader<never> = {
        list: () => Effect.succeed({ objects: [], truncated: false }),
      };
      const http = makeFakeHttpClient(() => new Response("ok", { status: 200 }));

      const result = yield* checkBackupFreshness({
        bucket: emptyBucket,
        bucketName: "executor-backups",
        stage: "prod",
        webhookUrl: Option.none(),
        retrySchedule: Schedule.recurs(2),
      }).pipe(Effect.provide(http.layer));

      expect(result.status).toBe("missing");
      expect(http.calls).toHaveLength(0);
    }),
  );
});
