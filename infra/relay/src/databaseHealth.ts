import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

export interface PlanetscaleMetricsSource {
  readonly organization: string;
  readonly database: string;
  readonly branch: string;
  readonly tokenId: string;
  readonly token: Redacted.Redacted<string>;
}

export interface HyperdriveAnalyticsSource {
  readonly accountId: string;
  readonly apiToken: Redacted.Redacted<string>;
  readonly configId: string;
}

export class DatabaseHealthError extends Schema.TaggedError<DatabaseHealthError>()(
  "DatabaseHealthError",
  { reason: Schema.String },
) {
  override get message() {
    return this.reason;
  }
}

const ScrapeTargets = Schema.Array(
  Schema.Struct({
    targets: Schema.Array(Schema.String),
    labels: Schema.Record(Schema.String, Schema.String),
  }),
);

const PoolSizes = Schema.Struct({
  data: Schema.NullOr(
    Schema.Struct({
      viewer: Schema.Struct({
        accounts: Schema.Array(
          Schema.Struct({
            hyperdrivePoolSizesAdaptiveGroups: Schema.Array(
              Schema.Struct({
                max: Schema.Struct({
                  maxPoolSize: Schema.Number,
                  currentPoolSize: Schema.Number,
                  waitingClients: Schema.Number,
                }),
              }),
            ),
          }),
        ),
      }),
    }),
  ),
  errors: Schema.optional(Schema.NullOr(Schema.Array(Schema.Struct({ message: Schema.String })))),
});

const POOL_SIZES_QUERY = `query ($accountTag: string!, $configId: string!, $start: Time!, $end: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      hyperdrivePoolSizesAdaptiveGroups(limit: 1, filter: { configId: $configId, datetime_geq: $start, datetime_leq: $end }) {
        max { maxPoolSize currentPoolSize waitingClients }
      }
    }
  }
}`;

const PRIMARY_CPU_SERIES = /^planetscale_pods_cpu_util_percentages\{([^}]*)\}\s+(\S+)/;

/** CPU of the Postgres container on the primary, from a Prometheus text scrape. */
export const primaryPostgresCpu = (metrics: string): number | undefined => {
  for (const line of metrics.split("\n")) {
    const match = PRIMARY_CPU_SERIES.exec(line);
    if (
      match?.[1]?.includes(`planetscale_role="primary"`) &&
      match[1].includes(`planetscale_container="postgres"`)
    ) {
      const value = Number(match[2]);
      if (Number.isFinite(value)) return value;
    }
  }
  return undefined;
};

const readPrimaryCpu = Effect.fn("DatabaseHealth.readPrimaryCpu")(function* (
  source: PlanetscaleMetricsSource,
) {
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  // Scrape URLs carry a signature that lasts a day, so discover them every time.
  const targets = yield* client
    .execute(
      HttpClientRequest.get(
        `https://api.planetscale.com/v1/organizations/${source.organization}/metrics`,
      ).pipe(
        HttpClientRequest.setHeader(
          "authorization",
          `token ${source.tokenId}:${Redacted.value(source.token)}`,
        ),
      ),
    )
    .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(ScrapeTargets)));
  const target = targets.find(
    ({ labels }) =>
      labels.planetscale_database_name === source.database &&
      labels.planetscale_branch_name === source.branch,
  );
  if (!target?.targets[0] || !target.labels.__metrics_path__) {
    return yield* new DatabaseHealthError({
      reason: `No metrics target for ${source.database}/${source.branch}`,
    });
  }
  const url = new URL(
    target.labels.__metrics_path__,
    `${target.labels.__scheme__ ?? "https"}://${target.targets[0]}`,
  );
  for (const [label, value] of Object.entries(target.labels)) {
    if (label.startsWith("__param_")) url.searchParams.set(label.slice("__param_".length), value);
  }
  const metrics = yield* client.get(url.toString()).pipe(Effect.flatMap((res) => res.text));
  const cpu = primaryPostgresCpu(metrics);
  if (cpu === undefined)
    return yield* new DatabaseHealthError({ reason: "No primary Postgres CPU series" });
  return cpu;
});

const readPoolSizes = Effect.fn("DatabaseHealth.readPoolSizes")(function* (
  source: HyperdriveAnalyticsSource,
) {
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  // Analytics trail real time by a minute or two.
  const end = DateTime.subtract(yield* DateTime.now, { minutes: 1 });
  const start = DateTime.subtract(end, { minutes: 5 });
  const response = yield* HttpClientRequest.post(
    "https://api.cloudflare.com/client/v4/graphql",
  ).pipe(
    HttpClientRequest.bearerToken(Redacted.value(source.apiToken)),
    HttpClientRequest.bodyJsonUnsafe({
      query: POOL_SIZES_QUERY,
      variables: {
        accountTag: source.accountId,
        configId: source.configId,
        start: DateTime.formatIso(start),
        end: DateTime.formatIso(end),
      },
    }),
    client.execute,
    Effect.flatMap(HttpClientResponse.schemaBodyJson(PoolSizes)),
  );
  if (response.errors?.length) {
    return yield* new DatabaseHealthError({ reason: "Hyperdrive analytics returned errors" });
  }
  const group = response.data?.viewer.accounts[0]?.hyperdrivePoolSizesAdaptiveGroups[0];
  if (!group) return yield* new DatabaseHealthError({ reason: "No Hyperdrive pool samples" });
  return group.max;
});

const isDatabaseHealthError = Schema.is(DatabaseHealthError);

const reportFailure = (source: string) => (error: { readonly _tag: string }) =>
  Effect.logWarning(`Database health: could not read ${source}`, {
    error: error._tag,
    ...(isDatabaseHealthError(error) ? { reason: error.reason } : {}),
  }).pipe(
    Effect.andThen(
      Effect.annotateCurrentSpan({ [`relay.database_health.${source}_failed`]: true }),
    ),
  );

/**
 * Records primary CPU and Hyperdrive pool pressure on the cron span, where the
 * relay monitors read them. A source that fails leaves its attributes unset.
 */
export const sample = (sources: {
  readonly planetscale: PlanetscaleMetricsSource | undefined;
  readonly hyperdrive: Effect.Effect<HyperdriveAnalyticsSource>;
}) =>
  Effect.all(
    [
      sources.planetscale
        ? readPrimaryCpu(sources.planetscale).pipe(
            Effect.timeout("20 seconds"),
            Effect.flatMap((cpu) =>
              Effect.annotateCurrentSpan({ "relay.database_health.primary_cpu_pct": cpu }),
            ),
            Effect.catch(reportFailure("planetscale")),
          )
        : Effect.void,
      sources.hyperdrive.pipe(
        Effect.flatMap(readPoolSizes),
        Effect.timeout("20 seconds"),
        Effect.flatMap((pool) =>
          Effect.annotateCurrentSpan({
            "relay.database_health.hyperdrive_waiting_clients_max": pool.waitingClients,
            "relay.database_health.hyperdrive_pool_size_max": pool.currentPoolSize,
            "relay.database_health.hyperdrive_pool_limit": pool.maxPoolSize,
          }),
        ),
        Effect.catch(reportFailure("hyperdrive")),
      ),
    ],
    { concurrency: 2, discard: true },
  ).pipe(Effect.withSpan("relay.database_health.sample"));
