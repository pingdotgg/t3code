import * as Cause from "effect/Cause";
import * as Aead from "effect/crypto/Aead";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Unify from "effect/Unify";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { RelayApi } from "@t3tools/contracts/relay";

import * as AccountDeletion from "./accounts/AccountDeletion.ts";
import * as ActivityShadow from "./activity/ActivityShadow.ts";
import * as PermissionFeed from "./activity/PermissionFeed.ts";
import * as PermissionOutbox from "./activity/PermissionOutbox.ts";
import * as AgentActivityPublisher from "./agentActivity/AgentActivityPublisher.ts";
import * as AgentActivityRows from "./agentActivity/AgentActivityRows.ts";
import * as ApnsClient from "./agentActivity/ApnsClient.ts";
import * as ApnsDeliveries from "./agentActivity/ApnsDeliveries.ts";
import * as ApnsDeliveryQueue from "./agentActivity/ApnsDeliveryQueue.ts";
import * as ApnsProviderTokens from "./agentActivity/ApnsProviderTokens.ts";
import * as DeliveryAttempts from "./agentActivity/DeliveryAttempts.ts";
import * as Devices from "./agentActivity/Devices.ts";
import * as FcmAssertionSigner from "./agentActivity/FcmAssertionSigner.ts";
import * as FcmClient from "./agentActivity/FcmClient.ts";
import * as FcmDeliveries from "./agentActivity/FcmDeliveries.ts";
import * as LiveActivities from "./agentActivity/LiveActivities.ts";
import * as MobileRegistrations from "./agentActivity/MobileRegistrations.ts";
import * as CloudMintSigner from "./auth/CloudMintSigner.ts";
import * as DpopProofs from "./auth/DpopProofs.ts";
import * as RelayTokens from "./auth/RelayTokens.ts";
import * as RelayConfiguration from "./Config.ts";
import * as RelayDb from "./db.ts";
import * as CloudflareApiPause from "./environments/CloudflareApiPause.ts";
import * as EnvironmentConnector from "./environments/EnvironmentConnector.ts";
import * as EnvironmentCredentials from "./environments/EnvironmentCredentials.ts";
import * as EnvironmentLinker from "./environments/EnvironmentLinker.ts";
import * as EnvironmentLinks from "./environments/EnvironmentLinks.ts";
import * as EnvironmentPublishSignatures from "./environments/EnvironmentPublishSignatures.ts";
import * as HostRequests from "./environments/HostRequests.ts";
import * as ManagedEndpointAllocations from "./environments/ManagedEndpointAllocations.ts";
import * as ManagedEndpointConnectorTokens from "./environments/ManagedEndpointConnectorTokens.ts";
import * as ManagedEndpointProvider from "./environments/ManagedEndpointProvider.ts";
import * as ManagedEndpointReaper from "./environments/ManagedEndpointReaper.ts";
import * as ManagedTunnelLimits from "./environments/ManagedTunnelLimits.ts";
import * as HeldHooks from "./hooks/HeldHooks.ts";
import * as HookForwarder from "./hooks/HookForwarder.ts";
import * as RelayHttpApi from "./http/Api.ts";
import * as DocsPage from "./http/docsPage.ts";
import * as MobileTelemetry from "./mobileTelemetry/MobileTelemetry.ts";
import * as Observability from "./observability.ts";
import * as T3ChatAccounts from "./t3chat/T3ChatAccounts.ts";
import * as WebCrypto from "./WebCrypto.ts";

export const layerWebcrypto = Layer.mergeAll(
  Aead.layerWebCrypto,
  Digest.layerWebCrypto,
  Mac.layerWebCrypto,
  Signature.layerWebCrypto,
).pipe(Layer.provideMerge(SecureRandom.layerWebCrypto));

export const layerHttpPlatformNotSupported = Layer.succeed(HttpPlatform.HttpPlatform, {
  platform: "web",
  compression: {
    algorithms: new Set<HttpPlatform.CompressionAlgorithm>(),
    compressResponse: (response) => Effect.succeed(response),
  },
  fileResponse: Effect.fn("HttpPlatform.fileResponse")(function () {
    return Effect.die("Relay API does not serve filesystem responses");
  }),
  fileWebResponse: Effect.fn("HttpPlatform.fileWebResponse")(function () {
    return Effect.die("Relay API does not serve file responses");
  }),
});

const layerRelayApi = Layer.mergeAll(
  RelayHttpApi.layerHealthApi,
  RelayHttpApi.layerMetadataApi,
  RelayHttpApi.layerMobileApi,
  RelayHttpApi.layerClientApi,
  RelayHttpApi.layerTokenApi,
  RelayHttpApi.layerDpopClientApi,
  RelayHttpApi.layerServerApi,
  RelayHttpApi.layerHostEnrollmentApi,
);

/**
 * Full relay domain runtime. What it still needs are its external boundaries: the database, identity
 * provider, HTTP, Cloudflare tunnels and DNS, email, queues, and the Durable Objects.
 */
export const layerRelayRuntime = Layer.empty.pipe(
  Layer.provideMerge(MobileRegistrations.layer),
  Layer.provideMerge(AgentActivityPublisher.layer),
  Layer.provideMerge(EnvironmentConnector.layer),
  Layer.provideMerge(
    HostRequests.layer.pipe(
      Layer.provideMerge(EnvironmentLinker.layer),
      Layer.provideMerge(
        Layer.mergeAll(HostRequests.layerStore, HostRequests.layerAccountAddresses),
      ),
    ),
  ),
  Layer.provideMerge(
    Layer.mergeAll(
      EnvironmentPublishSignatures.layer,
      ManagedEndpointReaper.layer,
      HeldHooks.layer,
      AccountDeletion.layer,
    ),
  ),
  Layer.provideMerge(ManagedEndpointProvider.layer),
  Layer.provideMerge(DpopProofs.layer),
  Layer.provideMerge(ApnsDeliveries.layer),
  Layer.provideMerge(
    FcmDeliveries.layer.pipe(
      Layer.provideMerge(
        FcmClient.layer.pipe(
          Layer.provide(FcmAssertionSigner.layer),
          Layer.provide(Layer.succeed(WebCrypto.WebCrypto, { subtle: globalThis.crypto.subtle })),
        ),
      ),
    ),
  ),
  Layer.provideMerge(ApnsClient.layer.pipe(Layer.provideMerge(ApnsProviderTokens.layer))),
  Layer.provideMerge(ApnsDeliveryQueue.layer),
  Layer.provideMerge(Layer.mergeAll(AgentActivityRows.layer, Devices.layer)),
  Layer.provideMerge(EnvironmentCredentials.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      CloudflareApiPause.layer,
      EnvironmentLinks.layer,
      ManagedEndpointAllocations.layer,
      ManagedEndpointConnectorTokens.layer,
      ManagedTunnelLimits.layer,
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(LiveActivities.layer, T3ChatAccounts.layer)),
  Layer.provideMerge(DeliveryAttempts.layer),
  Layer.provideMerge(ActivityShadow.layer.pipe(Layer.provideMerge(PermissionOutbox.layer))),
  Layer.provideMerge(RelayTokens.layer.pipe(Layer.provideMerge(CloudMintSigner.layer))),
  Layer.provideMerge(RelayDb.RelayTransactions.layer),
  Layer.provideMerge(layerWebcrypto),
);

export const layerRelayHttpApp = Layer.mergeAll(
  layerRelayApi,
  HookForwarder.layerApi.pipe(Layer.provide(HookForwarder.layer)),
  MobileTelemetry.layerApi,
  AccountDeletion.layerApi,
).pipe(
  Layer.provideMerge(RelayHttpApi.layerClientAuth),
  Layer.provideMerge(RelayHttpApi.layerDpopClientAuth),
  Layer.provideMerge(RelayHttpApi.layerEnvironmentAuth),
);

type RelayHttpAppProvides = Layer.Success<typeof layerRelayHttpApp>;

export const makeRelayRoutes = <E, R>(layerApp: Layer.Layer<RelayHttpAppProvides, E, R>) =>
  Layer.merge(
    Layer.mergeAll(
      HttpApiBuilder.layer(RelayApi, { openapiPath: "/openapi.json" }).pipe(
        Layer.provide(layerApp),
      ),
      DocsPage.layer,
      RelayHttpApi.layerDocsRedirectRoute,
    ).pipe(Layer.provide([Etag.layerWeak, layerHttpPlatformNotSupported, RelayHttpApi.layerCors])),
    RelayHttpApi.layerNotFoundRoute,
  );

export const makeRelayHttpEffect = <E, R>(layerApp: Layer.Layer<RelayHttpAppProvides, E, R>) =>
  makeRelayRoutes(layerApp).pipe(
    HttpRouter.toHttpEffect,
    Effect.provideService(HttpRouter.RouterConfig, RelayHttpApi.RELAY_HTTP_ROUTER_CONFIG),
    RelayHttpApi.withoutCapturedParentSpan,
    Effect.map((httpEffect) =>
      RelayHttpApi.traceRelayHttpRequestWith(httpEffect, Layer.empty).pipe(
        Observability.withSchemaErrorSpanAttributes,
      ),
    ),
  );

export const runRelayCronPrune = Effect.partition(
  [
    DpopProofs.DpopProofReplay.use((proofs) => proofs.pruneExpired),
    AgentActivityRows.AgentActivityRows.use((rows) => rows.prune),
    DeliveryAttempts.DeliveryAttempts.use((attempts) => attempts.pruneExpired),
    HostRequests.HostRequests.use((requests) => requests.pruneExpired),
    LiveActivities.LiveActivities.use((activities) => activities.clearExpiredAggregates),
    Devices.Devices.use((devices) => devices.pruneTokenless),
    EnvironmentLinks.EnvironmentLinks.use((links) => links.pruneRevoked),
    EnvironmentCredentials.EnvironmentCredentials.use((credentials) => credentials.pruneRevoked),
  ],
  (cleanup) => Unify.unify(cleanup),
  { concurrency: "unbounded" },
).pipe(
  Effect.flatMap(([, failures]) =>
    failures.length > 0
      ? Effect.logWarning("Failed to prune expired relay state", {
          failures: failures.map((failure) => failure._tag),
        })
      : Effect.void,
  ),
  Effect.catchCause((cause) =>
    Cause.hasInterrupts(cause)
      ? Effect.interrupt
      : Effect.logWarning("Failed to prune expired relay state", { cause }),
  ),
);

export const runRelayCronAccountDeletions = AccountDeletion.AccountDeletion.pipe(
  Effect.flatMap((accounts) => accounts.processPending.pipe(Effect.timeout("2 minutes"))),
  Effect.tap((result) =>
    result.failed > 0
      ? Effect.logError("Account deletions failed; retrying next sweep", result)
      : Effect.void,
  ),
  Effect.catchCause((cause) =>
    Cause.hasInterrupts(cause)
      ? Effect.interrupt
      : Effect.logError("Failed to process account deletions", { cause }),
  ),
);

export const runRelayCronTunnelReaper = ManagedEndpointReaper.ManagedEndpointReaper.pipe(
  // Sweeps run every minute; ending inside it keeps one from overlapping the next.
  Effect.flatMap((reaper) => reaper.sweep.pipe(Effect.timeout("55 seconds"))),
  Effect.tap((result) =>
    result.scanned > 0 ? Effect.logInfo("Finished managed tunnel cleanup", result) : Effect.void,
  ),
  Effect.catchCause((cause) =>
    Cause.hasInterrupts(cause)
      ? Effect.interrupt
      : Effect.logWarning("Failed to clean up inactive managed tunnels", { cause }),
  ),
);

export const runRelayCronPermissionFeed = RelayConfiguration.RelayConfiguration.pipe(
  Effect.flatMap(({ activityShadowPercent = 0 }) =>
    // Accounts copied before the shadow was turned off still have to hear that they were deleted.
    activityShadowPercent > 0
      ? PermissionFeed.deliverForOneMinute
      : PermissionFeed.deliverLeftovers,
  ),
);

export const runRelayCronIdleLiveActivities = AgentActivityPublisher.AgentActivityPublisher.pipe(
  Effect.flatMap((publisher) => publisher.endIdleLiveActivities),
  Effect.catchCause((cause) =>
    Cause.hasInterrupts(cause)
      ? Effect.interrupt
      : Effect.logWarning("Failed to end idle Live Activities", { cause }),
  ),
);
