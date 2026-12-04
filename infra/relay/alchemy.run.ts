// @effect-diagnostics anyUnknownInErrorContext:off layerMergeAllWithDependencies:off - Alchemy provider helpers expose framework-owned any requirements.
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as Axiom from "@alchemy.run/axiom";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle";
import * as Planetscale from "@alchemy.run/planetscale";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { PublishClientConfig, tokenDigest } from "./src/clientConfig.ts";
import {
  MobileSourceMapsReadCredentials,
  MobileSourceMapsUploadCredentials,
  RelayObservability,
} from "./src/observability.ts";
import { DeletionNoticeSender, ManagedEndpointZone, RelayApiZone } from "./src/zone.ts";

// T3 Connect's cloud resources outside Spacetime: the zone managed tunnels
// get their hostnames in, the Axiom dataset clients send traces to, the
// bucket mobile builds upload source maps to, and the domain account deletion
// notices are sent from.
export default Alchemy.Stack(
  "T3CodeRelay",
  {
    // The stack declares no Drizzle or PlanetScale resources any more, but
    // Alchemy refuses to plan while a state row's provider is unregistered.
    // Keep both until every stage that ran the Worker relay has deployed once.
    providers: Layer.mergeAll(
      Axiom.providers(),
      Cloudflare.providers(),
      Drizzle.providers(),
      Planetscale.providers(),
    ),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const managedEndpointZone = yield* ManagedEndpointZone.pipe(Effect.orDie);
    // The retired relay Worker's zone. Still declared because a resource
    // dropped from the stack is deleted on the next deploy, and this one is an
    // adopted Cloudflare zone.
    const relayApiZone = yield* RelayApiZone.pipe(Effect.orDie);
    const deletionNoticeFrom = yield* DeletionNoticeSender.pipe(Effect.orDie);
    const observability = yield* RelayObservability;
    const mobileSourceMapsUploadCredentials = yield* MobileSourceMapsUploadCredentials;
    const mobileSourceMapsReadCredentials = yield* MobileSourceMapsReadCredentials;
    yield* PublishClientConfig({
      mobileTracingUrl: observability.traces.otelTracesEndpoint,
      mobileTracingDataset: observability.traces.name,
      mobileTracingToken: observability.mobileIngestToken.token,
      clientTracingUrl: observability.traces.otelTracesEndpoint,
      clientTracingDataset: observability.traces.name,
      clientTracingToken: observability.clientIngestToken.token,
      tokenDigest: Output.map(
        Output.all(observability.mobileIngestToken.token, observability.clientIngestToken.token),
        tokenDigest,
      ),
    });

    return {
      relayApiZoneId: relayApiZone.zoneId,
      managedEndpointZoneId: managedEndpointZone.zoneId,
      mobileTracingUrl: observability.traces.otelTracesEndpoint,
      mobileTracingDataset: observability.traces.name,
      mobileTracingToken: observability.mobileIngestToken.token,
      clientTracingUrl: observability.traces.otelTracesEndpoint,
      clientTracingDataset: observability.traces.name,
      clientTracingToken: observability.clientIngestToken.token,
      mobileSourceMapsBucket: observability.mobileSourceMaps.bucketName,
      // The MOBILE_SOURCEMAPS_R2 secret for GitHub Actions and EAS Build.
      mobileSourceMapsUploadCredentials,
      // The T3 Connect module's mobile telemetry settings (its README's operator config).
      mobileSourceMapsReadCredentials,
      mobileTelemetryIngestToken: observability.mobileTelemetryIngestToken.token,
      mobileLogsDataset: observability.mobileLogs.name,
      mobileMetricsDataset: observability.mobileMetrics.name,
      // The module's DELETION_NOTICE_FROM.
      deletionNoticeFrom,
    };
  }),
);
