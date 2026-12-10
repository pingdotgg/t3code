// @effect-diagnostics nodeBuiltinImport:off - one sha256 inside a synchronous Output.map.
import * as NodeCrypto from "node:crypto";

import * as Alchemy from "alchemy";
import * as Axiom from "@alchemy.run/axiom";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Output from "alchemy/Output";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";

import { relayResourceNameForStage } from "./deploymentConfig.ts";
import { MobileMonitoring } from "./mobileTelemetry/monitoring.ts";
import { RelayMonitoring } from "./monitoring.ts";

const relayRecentSpansQuery = (dataset: string) =>
  [
    `['${dataset}']`,
    `| where isnotnull(span_id) or isnotnull(trace_id)`,
    `| extend requestMethod = column_ifexists('attributes.http.request.method', ''), path = column_ifexists('attributes.url.path', ''), endpoint = column_ifexists('attributes.http.route', ''), statusCode = column_ifexists('attributes.http.response.status_code', 0), customAttributes = column_ifexists('attributes.custom', dynamic({}))`,
    `| extend userId = customAttributes['user']['id']`,
    `| project _time, name, trace_id, span_id, duration, requestMethod, path, statusCode, endpoint, userId`,
    `| order by _time desc`,
    `| limit 200`,
  ].join("\n");

export const RelayObservability = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const minimalObservability = yield* Config.Boolean("RELAY_OBSERVABILITY_MINIMAL").pipe(
    Config.withDefault(false),
    Effect.orDie,
  );
  const traces = yield* Axiom.Dataset("RelayTracesDataset", {
    name: relayResourceNameForStage("t3-code-relay-traces", stage),
    kind: "otel:traces:v1",
    description: "T3 Code relay Worker HTTP request spans.",
    // Spans carry user ids; this keeps them inside the 30 days we promise for deleting account data.
    retentionDays: 28,
    useRetentionPeriod: true,
  });

  const workerIngestToken = yield* Axiom.ApiToken("RelayWorkerAxiomIngestToken", {
    name: relayResourceNameForStage("t3-code-relay-otel-ingest", stage),
    description: "Owned by Alchemy. Scoped OTLP ingest token for relay HTTP spans.",
    datasetCapabilities: Output.map(traces.name, (dataset) => ({
      [dataset]: { ingest: ["create" as const] },
    })),
  });

  const mobileIngestToken = yield* Axiom.ApiToken("RelayMobileAxiomIngestToken", {
    name: relayResourceNameForStage("t3-code-mobile-otel-ingest", stage),
    description: "Owned by Alchemy. Scoped OTLP ingest token for T3 Code mobile spans.",
    datasetCapabilities: Output.map(traces.name, (dataset) => ({
      [dataset]: { ingest: ["create" as const] },
    })),
  });

  const clientIngestToken = yield* Axiom.ApiToken("RelayClientAxiomIngestToken", {
    name: relayResourceNameForStage("t3-code-relay-client-otel-ingest", stage),
    description: "Owned by Alchemy. Scoped OTLP ingest token for first-party relay client spans.",
    datasetCapabilities: Output.map(traces.name, (dataset) => ({
      [dataset]: { ingest: ["create" as const] },
    })),
  });

  // expo-observe data, forwarded by src/mobileTelemetry. Mobile spans share the traces dataset.
  const mobileLogs = minimalObservability
    ? traces
    : yield* Axiom.Dataset("MobileLogsDataset", {
        name: relayResourceNameForStage("t3-code-mobile-logs", stage),
        kind: "otel:logs:v1",
        description: "T3 Code mobile app errors, crashes, and log events from expo-observe.",
        retentionDays: 30,
        useRetentionPeriod: true,
      });
  const mobileMetrics = minimalObservability
    ? traces
    : yield* Axiom.Dataset("MobileMetricsDataset", {
        name: relayResourceNameForStage("t3-code-mobile-metrics", stage),
        kind: "otel:metrics:v1",
        description: "T3 Code mobile app startup and update metrics from expo-observe.",
        retentionDays: 30,
        useRetentionPeriod: true,
      });
  const mobileTelemetryIngestToken = yield* Axiom.ApiToken("MobileTelemetryAxiomIngestToken", {
    name: relayResourceNameForStage("t3-code-mobile-telemetry-ingest", stage),
    description: "Owned by Alchemy. Scoped ingest token the relay forwards mobile telemetry with.",
    datasetCapabilities: Output.map(
      Output.all(traces.name, mobileLogs.name, mobileMetrics.name),
      (datasets) =>
        Object.fromEntries(
          Array.from(new Set(datasets)).map((dataset) => [dataset, { ingest: ["create" as const] }]),
        ),
    ),
  });

  // Read by the database health cron for Hyperdrive pool sizes.
  const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment;
  const analyticsToken = yield* Cloudflare.ApiToken.AccountApiToken("RelayAnalyticsToken", {
    name: relayResourceNameForStage("t3-code-relay-analytics-read", stage),
    policies: [
      {
        effect: "allow",
        permissionGroups: ["Account Analytics Read"],
        resources: { [`com.cloudflare.api.account.${accountId}`]: "*" },
      },
    ],
  });

  const mobileSourceMaps = yield* Cloudflare.R2.Bucket("MobileSourceMapsBucket", {
    name: mobileSourceMapsBucketName(stage),
    // R2 refuses to delete a non-empty bucket, which would half tear down every non-prod stage.
    forceDestroy: stage !== "prod",
  });

  if (!minimalObservability) {
    yield* Axiom.View("RelayRecentSpansView", {
      name: relayResourceNameForStage("t3-code-relay-recent-spans", stage),
      description: "Recent relay HTTP request spans.",
      datasets: [traces.name],
      aplQuery: Output.map(traces.name, relayRecentSpansQuery),
    });
  }

  yield* RelayMonitoring(traces);
  yield* MobileMonitoring(mobileLogs, traces);

  return {
    traces,
    workerIngestToken,
    mobileIngestToken,
    clientIngestToken,
    mobileLogs,
    mobileMetrics,
    mobileTelemetryIngestToken,
    mobileSourceMaps,
    analyticsToken,
  } as const;
});

const mobileSourceMapsBucketName = (stage: string) =>
  relayResourceNameForStage("t3-code-mobile-sourcemaps", stage);

/**
 * Write-only S3 credentials for the source maps bucket: the `MOBILE_SOURCEMAPS_R2` secret.
 * R2's S3 access key id is the API token's id and the secret the SHA-256 of its value.
 */
export const MobileSourceMapsUploadCredentials = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment;
  const bucketName = mobileSourceMapsBucketName(stage);
  const token = yield* Cloudflare.ApiToken.AccountApiToken("MobileSourceMapsUploadToken", {
    name: relayResourceNameForStage("t3-code-mobile-sourcemaps-upload", stage),
    policies: [
      {
        effect: "allow",
        permissionGroups: ["Workers R2 Storage Bucket Item Write"],
        resources: { [`com.cloudflare.edge.r2.bucket.${accountId}_default_${bucketName}`]: "*" },
      },
    ],
  });
  return Output.map(Output.all(token.tokenId, token.value), ([tokenId, value]) =>
    Redacted.make(
      JSON.stringify({
        endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
        bucketName,
        accessKeyId: tokenId,
        secretAccessKey: NodeCrypto.createHash("sha256")
          .update(Redacted.value(value))
          .digest("hex"),
      }),
    ),
  );
});

export const withSpanAttributes =
  (attributes: Record<string, unknown>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.annotateCurrentSpan(attributes).pipe(
      Effect.andThen(effect.pipe(Effect.annotateSpans(attributes))),
    );

const appendEncodedAttributes = (
  attributes: Record<string, unknown>,
  prefix: string,
  value: unknown,
): void => {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint" ||
    Array.isArray(value)
  ) {
    attributes[prefix] = value;
    return;
  }
  if (typeof value !== "object") {
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    appendEncodedAttributes(attributes, `${prefix}.${key}`, child);
  }
};

const schemaErrorAttributes = (error: unknown): Record<string, unknown> | undefined => {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const constructor = error.constructor;
  if (!Schema.isSchema(constructor)) {
    return undefined;
  }
  const encoded = Schema.encodeUnknownOption(constructor as unknown as Schema.Encoder<unknown>)(
    error,
  );
  if (Option.isNone(encoded) || typeof encoded.value !== "object" || encoded.value === null) {
    return undefined;
  }
  const tag = Reflect.get(encoded.value, "_tag");
  if (typeof tag !== "string") {
    return undefined;
  }

  const attributes: Record<string, unknown> = {
    "error.type": tag,
  };
  for (const [key, value] of Object.entries(encoded.value)) {
    if (key !== "_tag") {
      appendEncodedAttributes(attributes, `error.${key}`, value);
    }
  }
  return attributes;
};

const annotateSchemaError = (span: Tracer.Span, exit: Exit.Exit<unknown, unknown>): void => {
  if (Exit.isSuccess(exit)) {
    return;
  }
  for (const reason of exit.cause.reasons) {
    const error = Cause.isFailReason(reason)
      ? reason.error
      : Cause.isDieReason(reason)
        ? reason.defect
        : undefined;
    const attributes = schemaErrorAttributes(error);
    if (attributes) {
      for (const [key, value] of Object.entries(attributes)) {
        span.attribute(key, value);
      }
      return;
    }
  }
};

class RelayTraceSpan implements Tracer.Span {
  readonly _tag = "Span";
  private readonly delegate: Tracer.Span;

  constructor(delegate: Tracer.Span) {
    this.delegate = delegate;
  }

  get name() {
    return this.delegate.name;
  }
  get spanId() {
    return this.delegate.spanId;
  }
  get traceId() {
    return this.delegate.traceId;
  }
  get parent() {
    return this.delegate.parent;
  }
  get annotations() {
    return this.delegate.annotations;
  }
  get status() {
    return this.delegate.status;
  }
  get attributes() {
    return this.delegate.attributes;
  }
  get links() {
    return this.delegate.links;
  }
  get sampled() {
    return this.delegate.sampled;
  }
  get kind() {
    return this.delegate.kind;
  }

  end(endTime: bigint, exit: Exit.Exit<unknown, unknown>): void {
    annotateSchemaError(this.delegate, exit);
    this.delegate.end(endTime, exit);
  }

  attribute(key: string, value: unknown): void {
    this.delegate.attribute(key, value);
  }

  event(name: string, startTime: bigint, attributes?: Record<string, unknown>): void {
    this.delegate.event(name, startTime, attributes);
  }

  addLinks(links: ReadonlyArray<Tracer.SpanLink>): void {
    this.delegate.addLinks(links);
  }
}

const withSchemaErrorAttributes = (delegate: Tracer.Tracer): Tracer.Tracer =>
  Tracer.make({
    span: (options) => new RelayTraceSpan(delegate.span(options)),
    ...(delegate.context ? { context: delegate.context } : {}),
  });

export const withSchemaErrorSpanAttributes = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.flatMap(Effect.tracer, (tracer) =>
    effect.pipe(Effect.withTracer(withSchemaErrorAttributes(tracer))),
  );
