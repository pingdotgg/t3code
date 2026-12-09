import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import {
  BACKUP_MAX_AGE_MS,
  checkBackups,
  evaluateBackups,
  type BackupBucket,
  type BackupObject,
} from "./backupMonitor.ts";

const HOUR_MS = 60 * 60 * 1000;
const NOW_MS = Date.UTC(2026, 11, 8, 6, 0, 0);
const webhookUrl = Redacted.make("https://hooks.slack.com/services/T00/B00/secret");

const archive = (key: string, ageMs: number, size = 1024): BackupObject => ({
  key,
  size,
  uploaded: DateTime.toDateUtc(DateTime.makeUnsafe(NOW_MS - ageMs)),
});

const bucketOf = (objects: ReadonlyArray<BackupObject>): BackupBucket<never> => ({
  list: () => Effect.succeed({ objects }),
});

const fakeHttpClient = () => {
  const bodies: Array<unknown> = [];
  const layer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.sync(() => {
        bodies.push(
          request.body._tag === "Uint8Array"
            ? JSON.parse(new TextDecoder().decode(request.body.body))
            : undefined,
        );
        return HttpClientResponse.fromWeb(request, new Response("", { status: 200 }));
      }),
    ),
  );
  return { bodies, layer };
};

const check = <E>(bucket: BackupBucket<E>) => checkBackups({ bucket, stage: "prod", webhookUrl });

describe("evaluateBackups", () => {
  it("picks the newest archive", () => {
    const result = evaluateBackups(
      [
        archive("executor-20261206T020000Z.tar.zst.age", 52 * HOUR_MS),
        archive("executor-20261208T020000Z.tar.zst.age", 4 * HOUR_MS),
        archive("executor-20261207T020000Z.tar.zst.age", 28 * HOUR_MS),
      ],
      NOW_MS,
    );
    expect(result).toMatchObject({
      status: "fresh",
      newest: { key: "executor-20261208T020000Z.tar.zst.age" },
      ageMs: 4 * HOUR_MS,
    });
  });

  it("treats the exact 26-hour boundary as fresh and anything older as stale", () => {
    const key = "executor-20261207T040000Z.tar.zst.age";
    expect(evaluateBackups([archive(key, BACKUP_MAX_AGE_MS)], NOW_MS).status).toBe("fresh");
    expect(evaluateBackups([archive(key, BACKUP_MAX_AGE_MS + 1)], NOW_MS).status).toBe("stale");
  });

  it("ignores empty objects and other keys", () => {
    const result = evaluateBackups(
      [
        archive("executor-20261208T020000Z.tar.zst.age", HOUR_MS, 0),
        archive("executor-20261208T020000Z.tmp", HOUR_MS),
        archive("notes.txt", HOUR_MS),
      ],
      NOW_MS,
    );
    expect(result).toEqual({ status: "missing" });
  });
});

describe("checkBackups", () => {
  it.effect("posts an alert naming the newest backup when it is stale", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const http = fakeHttpClient();

      const result = yield* check(
        bucketOf([archive("executor-20261207T020000Z.tar.zst.age", 28 * HOUR_MS)]),
      ).pipe(Effect.provide(http.layer));

      expect(result.status).toBe("stale");
      expect(http.bodies).toEqual([
        {
          text: expect.stringContaining("executor-20261207T020000Z.tar.zst.age"),
          content: expect.stringContaining("executor-20261207T020000Z.tar.zst.age"),
        },
      ]);
    }),
  );

  it.effect("alerts when the bucket holds no archive or cannot be listed", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW_MS);
      const http = fakeHttpClient();
      const failing: BackupBucket<string> = { list: () => Effect.fail("list failed") };

      const missing = yield* check(bucketOf([])).pipe(Effect.provide(http.layer));
      const errored = yield* check(failing).pipe(Effect.provide(http.layer));

      expect(missing.status).toBe("missing");
      expect(errored.status).toBe("error");
      expect(http.bodies).toHaveLength(2);
    }),
  );
});
