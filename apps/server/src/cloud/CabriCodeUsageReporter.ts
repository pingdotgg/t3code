import {
  CABRICODE_USAGE_REPORT_MAX_BUCKETS,
  type CabriCodeUsageBucketInput,
  CabriCodeUsageReportInput,
  CabriCodeUsageReportResult,
} from "@t3tools/contracts/cabricodeCloud";
import {
  type UsageBucket,
  UsageDay,
  type UsageReadError,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as UsageService from "../usage/UsageService.ts";
import { CabriCodeUsageReporting } from "./CabriCodeTunnelClient.ts";
import { readRelayConnection } from "./config.ts";

const REPORT_INTERVAL = Duration.minutes(15);
/** While the org has not opted in, or its cloud cannot take usage yet. */
const DECLINED_INTERVAL = Duration.hours(1);
const REQUEST_TIMEOUT = "10 seconds";
/** Today and the days before it, for a machine that was off or offline when a day ended. */
const REPORTED_DAYS = 7;
const MAX_TURNS = 2_147_483_647;

/** A custom model may be named by the file it was loaded from, which nobody is to learn. */
const PATH_LIKE = /^(?:[/\\~.]|[a-z]:[/\\]|[a-z][a-z0-9+.-]*:\/\/|file:)|\\/iu;

const modelName = (model: string) => {
  const name = model.replace(/\p{Cc}/gu, "").trim();
  if (name === "") return "unknown";
  return PATH_LIKE.test(name) ? "local" : name.slice(0, 128).trim();
};

const count = (value: number, max = Number.MAX_SAFE_INTEGER) =>
  Number.isNaN(value) ? 0 : Math.min(max, Math.max(0, Math.round(value)));

/**
 * All that leaves the machine: a day, a provider, a model, and counts. Names every field it takes,
 * so that one added to `UsageBucket` later stays here, as `sourcePath` does.
 */
export const usageReportBuckets = (
  buckets: ReadonlyArray<UsageBucket>,
): ReadonlyArray<CabriCodeUsageBucketInput> => {
  const byModel = new Map<string, CabriCodeUsageBucketInput>();
  for (const { day, provider, model: named, totals, costUsd, records } of buckets) {
    const model = modelName(named);
    const key = JSON.stringify([day, provider, model]);
    const held = byModel.get(key);
    byModel.set(key, {
      bucketDate: day,
      provider,
      model,
      turnCount: count((held?.turnCount ?? 0) + records, MAX_TURNS),
      inputTokens: count((held?.inputTokens ?? 0) + totals.uncachedInputTokens),
      outputTokens: count((held?.outputTokens ?? 0) + totals.outputTokens),
      cacheReadTokens: count((held?.cacheReadTokens ?? 0) + totals.cachedInputTokens),
      cacheWriteTokens: count((held?.cacheWriteTokens ?? 0) + totals.cacheCreationTokens),
      estimatedCostUsdMicros: count((held?.estimatedCostUsdMicros ?? 0) + costUsd * 1_000_000),
    });
  }
  return [...byModel.values()];
};

/** Counts nothing, so the cloud keeps nothing of it: its answer only says whether the org agreed. */
const question = (bucketDate: string): CabriCodeUsageBucketInput => ({
  bucketDate,
  provider: "none",
  model: "none",
  turnCount: 0,
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  estimatedCostUsdMicros: 0,
});

/**
 * Tells the cloud this machine is linked to how much its models were used, once the org has opted
 * in. Runs until it is interrupted.
 */
export const make = Effect.fnUntraced(function* (source: {
  /** Read again each time: a relink replaces the credential. */
  readonly connection: Effect.Effect<Effect.Success<typeof readRelayConnection>>;
  readonly readSummary: (
    input: UsageSummaryInput,
  ) => Effect.Effect<Pick<UsageSummary, "buckets">, UsageReadError>;
}) {
  const httpClient = yield* HttpClient.HttpClient;
  // Outlives a connection, or a machine whose tunnel flaps would scan its transcripts each time.
  let nextAt = 0;

  /** Whether the org wants more of it. */
  const send = Effect.fn("CabriCodeUsageReporter.send")(function* (
    buckets: ReadonlyArray<CabriCodeUsageBucketInput>,
  ) {
    const connection = yield* source.connection;
    if (connection === null) return false;
    const request = yield* HttpClientRequest.post(new URL("/v1/usage/report", connection.url)).pipe(
      HttpClientRequest.bearerToken(connection.environmentCredential),
      HttpClientRequest.schemaBodyJson(CabriCodeUsageReportInput)({ buckets }),
    );
    const response = yield* httpClient.execute(request);
    // A cloud from before this route.
    if (response.status === 404) return false;
    const reply = yield* HttpClientResponse.filterStatusOk(response).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(CabriCodeUsageReportResult)),
    );
    return reply.reportingEnabled;
  }, Effect.timeout(REQUEST_TIMEOUT));

  /** How long to wait before the next one. */
  const report = Effect.fn("CabriCodeUsageReporter.report")(
    function* () {
      const now = yield* DateTime.now;
      const today = DateTime.formatIsoDateUtc(now);
      // Asked every time and before anything is read: it may be another org's machine by now.
      if (!(yield* send([question(today)]))) return DECLINED_INTERVAL;
      const { buckets } = yield* source.readSummary({
        sinceDay: UsageDay.make(
          DateTime.formatIsoDateUtc(DateTime.subtract(now, { days: REPORTED_DAYS - 1 })),
        ),
        untilDay: UsageDay.make(today),
        timeZone: "UTC",
        maxStaleMs: Duration.toMillis(REPORT_INTERVAL),
      });
      const rows = usageReportBuckets(buckets);
      for (let sent = 0; sent < rows.length; sent += CABRICODE_USAGE_REPORT_MAX_BUCKETS) {
        const chunk = rows.slice(sent, sent + CABRICODE_USAGE_REPORT_MAX_BUCKETS);
        if (!(yield* send(chunk))) return DECLINED_INTERVAL;
      }
      return REPORT_INTERVAL;
    },
    Effect.catch((cause) =>
      Effect.logWarning("Could not report this machine's usage to the cloud", { cause }).pipe(
        Effect.as(REPORT_INTERVAL),
      ),
    ),
  );

  return {
    keepReporting: Effect.gen(function* () {
      yield* Effect.sleep(Duration.millis(Math.max(0, nextAt - (yield* Clock.currentTimeMillis))));
      const wait = yield* report();
      nextAt = (yield* Clock.currentTimeMillis) + Duration.toMillis(wait);
    }).pipe(Effect.forever, Effect.asVoid),
  };
});

export const layer = Layer.effect(
  CabriCodeUsageReporting,
  Effect.gen(function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    const { readSummary } = yield* UsageService.UsageService;
    const connection = readRelayConnection.pipe(
      Effect.provideService(ServerSecretStore.ServerSecretStore, secrets),
    );
    return yield* make({ connection, readSummary });
  }),
);
