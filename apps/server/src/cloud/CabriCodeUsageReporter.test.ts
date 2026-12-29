import { describe, expect, it } from "@effect/vitest";
import { CabriCodeUsageReportInput } from "@t3tools/contracts/cabricodeCloud";
import { type UsageBucket, UsageDay, type UsageSummaryInput } from "@t3tools/contracts/usage";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as CabriCodeUsageReporter from "./CabriCodeUsageReporter.ts";

const { usageReportBuckets } = CabriCodeUsageReporter;
const decodeReport = Schema.decodeUnknownSync(CabriCodeUsageReportInput);

const bucket = (overrides: Partial<UsageBucket> = {}): UsageBucket => ({
  day: UsageDay.make("2026-12-28"),
  provider: "claude",
  model: "claude-opus-5-6",
  totals: {
    uncachedInputTokens: 100,
    cachedInputTokens: 2_000,
    cacheCreationTokens: 30,
    outputTokens: 40,
    reasoningTokens: 5,
  },
  costUsd: 0.1,
  cacheSavingsUsd: 1,
  costSource: "modelPriced",
  records: 3,
  unpricedRecords: 0,
  sessions: 1,
  ...overrides,
});

describe("what leaves the machine", () => {
  it("is a day, a provider, a model and counts, summed over the folders they came from", () => {
    const secret = "/home/ada/secret-project";
    const later = { prompt: secret, threadTitle: secret };
    const reported = usageReportBuckets([
      bucket({ sourcePath: `${secret}/a.jsonl` }),
      bucket({ sourcePath: `${secret}/b.jsonl`, costUsd: 0.2, records: 1 }),
      bucket({ day: UsageDay.make("2026-12-29"), ...later }),
    ]);
    const counts = {
      turnCount: 3,
      inputTokens: 100,
      outputTokens: 40,
      cacheReadTokens: 2_000,
      cacheWriteTokens: 30,
      estimatedCostUsdMicros: 100_000,
    };
    const model = { provider: "claude", model: "claude-opus-5-6" };
    expect(reported).toEqual([
      {
        ...model,
        bucketDate: "2026-12-28",
        turnCount: 4,
        inputTokens: 200,
        outputTokens: 80,
        cacheReadTokens: 4_000,
        cacheWriteTokens: 60,
        estimatedCostUsdMicros: 300_000,
      },
      { ...model, bucketDate: "2026-12-29", ...counts },
    ]);
    expect(JSON.stringify(reported)).not.toContain("secret");
  });

  it.each([
    ["/home/ada/models/secret.gguf", "local"],
    ["~/models/secret.gguf", "local"],
    ["./secret.gguf", "local"],
    ["C:\\models\\secret.gguf", "local"],
    ["\\\\nas\\secret.gguf", "local"],
    ["models\\secret.gguf", "local"],
    ["file:///home/ada/secret.gguf", "local"],
    ["http://10.0.0.7:8080/secret", "local"],
    ["anthropic/claude-opus-5-6", "anthropic/claude-opus-5-6"],
    ["llama3:70b", "llama3:70b"],
    ["\u0000", "unknown"],
    ["m".repeat(500), "m".repeat(128)],
  ])("calls the model %j %j", (model, expected) => {
    expect(usageReportBuckets([bucket({ model })])[0]!.model).toBe(expected);
  });

  it("is always something the cloud takes, whatever a transcript claims", () => {
    const absurd = bucket({ costUsd: Number.NaN, records: 2 ** 40 });
    const buckets = usageReportBuckets([
      absurd,
      bucket({ model: "refund", costUsd: -4 }),
      bucket({ model: "endless", costUsd: Number.POSITIVE_INFINITY }),
    ]);
    expect(decodeReport({ buckets }).buckets).toHaveLength(3);
  });
});

/** A reporter whose cloud answers with `answer`, and what it sent and read. */
const start = Effect.fnUntraced(function* (
  answer: (sent: number) => { readonly status?: number; readonly body?: unknown },
  buckets: ReadonlyArray<UsageBucket> = [bucket()],
) {
  const sent: Array<CabriCodeUsageReportInput> = [];
  const read: Array<UsageSummaryInput> = [];
  let linked = true;
  const httpClient = HttpClient.make((request) =>
    Effect.sync(() => {
      expect(request.method).toBe("POST");
      expect(request.url).toBe("https://cloud.example.test/v1/usage/report");
      expect(request.headers.authorization).toBe("Bearer credential");
      if (request.body._tag !== "Uint8Array") throw new Error("Sent no JSON.");
      sent.push(decodeReport(JSON.parse(new TextDecoder().decode(request.body.body))));
      const { status = 200, body } = answer(sent.length);
      return HttpClientResponse.fromWeb(request, Response.json(body ?? {}, { status }));
    }),
  );
  const { keepReporting } = yield* CabriCodeUsageReporter.make({
    connection: Effect.sync(() =>
      linked ? { url: "https://cloud.example.test", environmentCredential: "credential" } : null,
    ),
    readSummary: (input) =>
      Effect.sync(() => {
        read.push(input);
        return { buckets };
      }),
  }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
  yield* TestClock.setTime(Date.UTC(2026, 11, 29, 12));
  return { sent, read, keepReporting, unlink: () => void (linked = false) };
});

const agreed = { body: { accepted: 1, reportingEnabled: true } };
const declined = { body: { accepted: 0, reportingEnabled: false } };
const COUNTERS = ["turnCount", "inputTokens", "outputTokens", "estimatedCostUsdMicros"] as const;

describe("reporting", () => {
  it.effect("reads and sends nothing until the org agrees, and asks again each hour", () =>
    Effect.gen(function* () {
      let orgAgrees = false;
      const { sent, read, keepReporting } = yield* start(() => (orgAgrees ? agreed : declined));
      yield* Effect.forkScoped(keepReporting);
      yield* TestClock.adjust("59 minutes");
      expect(sent).toHaveLength(1);
      expect(COUNTERS.map((name) => sent[0]!.buckets[0]![name])).toEqual([0, 0, 0, 0]);
      expect(read).toEqual([]);

      orgAgrees = true;
      yield* TestClock.adjust("1 minute");
      expect(read).toMatchObject([
        { sinceDay: "2026-12-23", untilDay: "2026-12-29", timeZone: "UTC" },
      ]);
      expect(sent).toHaveLength(3);
      expect(sent[2]!.buckets).toEqual(usageReportBuckets([bucket()]));
      yield* TestClock.adjust("15 minutes");
      expect(sent).toHaveLength(5);

      orgAgrees = false;
      yield* TestClock.adjust("15 minutes");
      yield* TestClock.adjust("59 minutes");
      expect(sent).toHaveLength(6);
      yield* TestClock.adjust("1 minute");
      expect(sent).toHaveLength(7);
      expect(read).toHaveLength(2);
    }),
  );

  it.effect("sends what one report cannot hold in several, and stops once the org declines", () =>
    Effect.gen(function* () {
      const many = Array.from({ length: 250 }, (_, index) => bucket({ model: `model-${index}` }));
      const { sent, keepReporting } = yield* start(
        (count) => (count === 7 ? declined : agreed),
        many,
      );
      yield* Effect.forkScoped(keepReporting);
      yield* TestClock.adjust("1 second");
      expect(sent.map(({ buckets }) => buckets.length)).toEqual([1, 100, 100, 50]);
      yield* TestClock.adjust("15 minutes");
      expect(sent.slice(4).map(({ buckets }) => buckets.length)).toEqual([1, 100, 100]);
    }),
  );

  it.effect("keeps its pace through a cloud that is old or broken, and a tunnel that flaps", () =>
    Effect.gen(function* () {
      const { sent, read, unlink, keepReporting } = yield* start((count) => ({
        status: count === 1 ? 503 : 404,
      }));
      for (let connection = 0; connection < 5; connection += 1) {
        const tunnel = yield* Effect.forkScoped(keepReporting);
        yield* TestClock.adjust("1 minute");
        yield* Fiber.interrupt(tunnel);
      }
      expect(sent).toHaveLength(1);
      yield* Effect.forkScoped(keepReporting);
      yield* TestClock.adjust("15 minutes");
      expect(sent).toHaveLength(2);
      unlink();
      yield* TestClock.adjust("2 hours");
      expect(sent).toHaveLength(2);
      expect(read).toEqual([]);
    }),
  );
});
