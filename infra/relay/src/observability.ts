// @effect-diagnostics nodeBuiltinImport:off - one sha256 inside a synchronous Output.map.
import * as NodeCrypto from "node:crypto";

import * as Alchemy from "alchemy";
import * as Axiom from "@alchemy.run/axiom";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Output from "alchemy/Output";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";

import { relayResourceNameForStage } from "./deploymentConfig.ts";

// The Axiom dataset web, desktop, mobile and CLI clients send connection
// traces to, with a scoped ingest token for mobile and one for the rest; the
// datasets the T3 Connect module forwards mobile crash reports and metrics to;
// and the bucket mobile builds upload source maps and dSYMs to.
export const RelayObservability = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const traces = yield* Axiom.Dataset("RelayTracesDataset", {
    name: relayResourceNameForStage("t3-code-relay-traces", stage),
    kind: "otel:traces:v1",
    description: "T3 Code client connection spans.",
    // Inside the 30 days we promise for deleting account data.
    retentionDays: 28,
    useRetentionPeriod: true,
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

  // expo-observe data, forwarded by the T3 Connect module. Mobile spans share the traces dataset.
  const mobileLogs = yield* Axiom.Dataset("MobileLogsDataset", {
    name: relayResourceNameForStage("t3-code-mobile-logs", stage),
    kind: "otel:logs:v1",
    description: "T3 Code mobile app errors, crashes, and log events from expo-observe.",
    retentionDays: 30,
    useRetentionPeriod: true,
  });
  const mobileMetrics = yield* Axiom.Dataset("MobileMetricsDataset", {
    name: relayResourceNameForStage("t3-code-mobile-metrics", stage),
    kind: "otel:metrics:v1",
    description: "T3 Code mobile app startup and update metrics from expo-observe.",
    retentionDays: 30,
    useRetentionPeriod: true,
  });
  const mobileTelemetryIngestToken = yield* Axiom.ApiToken("MobileTelemetryAxiomIngestToken", {
    name: relayResourceNameForStage("t3-code-mobile-telemetry-ingest", stage),
    description:
      "Owned by Alchemy. Scoped ingest token the T3 Connect module forwards mobile telemetry with.",
    datasetCapabilities: Output.map(
      Output.all(traces.name, mobileLogs.name, mobileMetrics.name),
      (datasets) =>
        Object.fromEntries(datasets.map((dataset) => [dataset, { ingest: ["create" as const] }])),
    ),
  });

  const mobileSourceMaps = yield* Cloudflare.R2.Bucket("MobileSourceMapsBucket", {
    name: mobileSourceMapsBucketName(stage),
    // R2 refuses to delete a non-empty bucket, which would half tear down every non-prod stage.
    forceDestroy: stage !== "prod",
  });

  return {
    traces,
    mobileIngestToken,
    clientIngestToken,
    mobileLogs,
    mobileMetrics,
    mobileTelemetryIngestToken,
    mobileSourceMaps,
  } as const;
});

const mobileSourceMapsBucketName = (stage: string) =>
  relayResourceNameForStage("t3-code-mobile-sourcemaps", stage);

/**
 * S3 credentials for the source maps bucket, as JSON. R2's S3 access key id is
 * the API token's id and the secret the SHA-256 of its value.
 */
const mobileSourceMapsCredentials = Effect.fn("mobileSourceMapsCredentials")(function* (
  id: string,
  name: string,
  permission: "Workers R2 Storage Bucket Item Write" | "Workers R2 Storage Bucket Item Read",
) {
  const { stage } = yield* Alchemy.Stack;
  const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment;
  const bucketName = mobileSourceMapsBucketName(stage);
  const token = yield* Cloudflare.ApiToken.AccountApiToken(id, {
    name: relayResourceNameForStage(name, stage),
    policies: [
      {
        effect: "allow",
        permissionGroups: [permission],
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

/** Write-only: the `MOBILE_SOURCEMAPS_R2` secret that builds upload with. */
export const MobileSourceMapsUploadCredentials = mobileSourceMapsCredentials(
  "MobileSourceMapsUploadToken",
  "t3-code-mobile-sourcemaps-upload",
  "Workers R2 Storage Bucket Item Write",
);

/** Read-only: the T3 Connect module's `MOBILE_SOURCEMAPS_R2_READ`, for symbolicating stacks. */
export const MobileSourceMapsReadCredentials = mobileSourceMapsCredentials(
  "MobileSourceMapsReadToken",
  "t3-code-mobile-sourcemaps-read",
  "Workers R2 Storage Bucket Item Read",
);
