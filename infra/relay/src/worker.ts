import * as Alchemy from "alchemy";
import * as Axiom from "@alchemy.run/axiom";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle/Postgres";
import * as Arr from "effect/Array";
import * as Config from "effect/Config";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Headers from "effect/http/Headers";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpServerRequest from "effect/http/HttpServerRequest";

import { RELAY_PRESENCE_PROTOCOL } from "@t3tools/contracts/relay";

import * as AccountEmails from "./accounts/AccountEmails.ts";
import * as ActivityAccountObject from "./activity/ActivityAccountObject.ts";
import * as ActivityObjects from "./activity/ActivityObjects.ts";
import * as ActivityShadow from "./activity/ActivityShadow.ts";
import * as PermissionWatermarkObject from "./activity/PermissionWatermarkObject.ts";
import * as PushTokenOwnerObject from "./activity/PushTokenOwnerObject.ts";
import { encodePresenceVisitor, PRESENCE_VISITOR_HEADER } from "./activity/presenceVisitor.ts";
import { NO_OBJECT } from "./activity/PushTokenOwnerStore.ts";
import { tokenDigest } from "./activity/tokenClaims.ts";
import { Activity } from "./activityWorker.ts";
import * as AgentActivityPublisher from "./agentActivity/AgentActivityPublisher.ts";
import { AGENT_ACTIVITY_PUBLISH_RATE_LIMIT } from "./agentActivity/publishRateLimit.ts";
import * as ApnsDeliveries from "./agentActivity/ApnsDeliveries.ts";
import * as ApnsDeliveryQueue from "./agentActivity/ApnsDeliveryQueue.ts";
import * as FcmDeliveryQueueConsumer from "./agentActivity/FcmDeliveryQueueConsumer.ts";
import * as FcmDeliveryQueueSender from "./agentActivity/FcmDeliveryQueueSender.ts";
import { CloudMintKeyPair } from "./auth/CloudMintKeyPair.ts";
import * as ClerkHttpClient from "./auth/ClerkHttpClient.ts";
import * as IdentityProvider from "./auth/IdentityProvider.ts";
import * as CloudflareApiPause from "./environments/CloudflareApiPause.ts";
import * as RelayConfiguration from "./Config.ts";
import * as DatabaseHealth from "./databaseHealth.ts";
import * as RelayDb from "./db.ts";
import {
  MANAGED_ENDPOINT_ZONE_OWNER_STAGE,
  RELAY_WORKER_OBSERVABILITY,
} from "./deploymentConfig.ts";
import * as HostRequests from "./environments/HostRequests.ts";
import * as ManagedEndpointProvider from "./environments/ManagedEndpointProvider.ts";
import * as ManagedEndpointReleaseQueue from "./environments/ManagedEndpointReleaseQueue.ts";
import * as ManagedTunnelBinding from "./environments/ManagedTunnelBinding.ts";
import * as HookForwarder from "./hooks/HookForwarder.ts";
import * as Presence from "./http/presence.ts";
import * as HookInbox from "./hooks/HookInbox.ts";
import * as HookInboxObject from "./hooks/HookInboxObject.ts";
import * as MobileTelemetry from "./mobileTelemetry/MobileTelemetry.ts";
import * as Observability from "./observability.ts";
import { RelayObservability } from "./observability.ts";
import {
  RelayApnsDeliveryDeadLetterQueue,
  RelayApnsDeliveryQueue,
  RelayFcmDeliveryDeadLetterQueue,
  RelayFcmDeliveryQueue,
  RelayTunnelReleaseDeadLetterQueue,
  RelayTunnelReleaseQueue,
} from "./queues.ts";
import * as RelayRuntime from "./runtime.ts";
import * as SharedCache from "./SharedCache.ts";
import { ManagedEndpointZone, RelayApiZone, RelayDeploymentConfig } from "./zone.ts";

const ApnsDeliveryJobSigningSecret = Alchemy.makeRandom("ApnsDeliveryJobSigningSecret", {
  bytes: 32,
});
// Replacing it only turns every cached connector token into a cache miss.
const ManagedEndpointConnectorTokenKey = Alchemy.makeRandom("ManagedEndpointConnectorTokenKey", {
  bytes: 32,
});

export class Api extends Cloudflare.Worker<Api, {}>()("Api") {}

export const layer = Api.make(
  RelayDeploymentConfig.pipe(
    Effect.map(({ relayPublicDomain }) => ({
      main: import.meta.filename,
      compatibility: {
        date: "2026-05-22",
        flags: ["nodejs_compat"],
      },
      // Requests run several Postgres queries in sequence. At the user's edge
      // each one paid the round trip to the database (~300 ms from JNB); next
      // to PlanetScale `us-west` the request pays that distance once.
      placement: { region: "aws:us-west-2" },
      domain: relayPublicDomain,
      observability: RELAY_WORKER_OBSERVABILITY,
    })),
    Effect.orDie,
  ),
  Effect.gen(function* () {
    const { relayPublicOrigin, stage, relayApiZoneName } = yield* RelayDeploymentConfig;
    const apnsDeliveryQueue = yield* RelayApnsDeliveryQueue;
    const apnsDeliveryDeadLetterQueue = yield* RelayApnsDeliveryDeadLetterQueue;
    const fcmDeliveryQueue = yield* RelayFcmDeliveryQueue;
    const fcmDeliveryDeadLetterQueue = yield* RelayFcmDeliveryDeadLetterQueue;
    const tunnelReleaseQueue = yield* RelayTunnelReleaseQueue;
    const tunnelReleaseDeadLetterQueue = yield* RelayTunnelReleaseDeadLetterQueue;
    const cloudMintKeyPair = yield* CloudMintKeyPair;
    const relayApiZone = yield* RelayApiZone;
    const managedEndpointZone = yield* ManagedEndpointZone;
    const randomApnsDeliveryJobSigningSecret = yield* ApnsDeliveryJobSigningSecret;
    const randomConnectorTokenKey = yield* ManagedEndpointConnectorTokenKey;
    const observability = yield* RelayObservability;
    const versionMetadata = yield* Cloudflare.Workers.VersionMetadata();

    const { apns: apnsCredentials, fcmServiceAccount } =
      yield* RelayConfiguration.pushCredentialsConfig;
    const apnsDeliveryJobSigningSecret = yield* randomApnsDeliveryJobSigningSecret;
    const connectorTokenKey = yield* randomConnectorTokenKey;
    const apnsDeliveryQueueSender = yield* Cloudflare.Queues.WriteQueue(apnsDeliveryQueue);
    const fcmDeliveryQueueSender = yield* Cloudflare.Queues.WriteQueue(fcmDeliveryQueue);
    const tunnelReleaseQueueSender = yield* Cloudflare.Queues.WriteQueue(tunnelReleaseQueue);

    const clerkSecretKey = yield* Config.Redacted("CLERK_SECRET_KEY");
    const clerkPublishableKey = yield* Config.String("CLERK_PUBLISHABLE_KEY");
    const clerkJwtAudience = yield* Config.String("CLERK_JWT_AUDIENCE");
    const clerkWebhookSigningSecret = Option.getOrUndefined(
      Option.filter(
        yield* Config.option(Config.Redacted("CLERK_WEBHOOK_SIGNING_SECRET")),
        (value) => Redacted.value(value).trim().length > 0,
      ),
    );
    const t3ChatLinkSecret = Option.getOrUndefined(
      Option.filter(
        yield* Config.option(Config.Redacted("T3CHAT_LINK_SECRET")),
        (value) => Redacted.value(value).trim().length > 0,
      ),
    );
    const t3ChatBaseUrl = yield* Config.String("T3CHAT_URL").pipe(
      Config.withDefault("https://t3.chat"),
    );

    const cloudMintPrivateKey = yield* cloudMintKeyPair.privateKey;
    const cloudMintPublicKey = yield* cloudMintKeyPair.publicKey;
    const relayHyperdrive = yield* RelayDb.RelayHyperdrive;
    const hyperdrive = yield* Cloudflare.Hyperdrive.Connect(relayHyperdrive);
    // Named statements collide behind Hyperdrive transaction pooling (Effect-TS/effect#8320); use unnamed statements.
    const db = yield* Drizzle.Postgres(hyperdrive.connectionString, {
      client: { prepare: false },
    });

    const managedEndpointTunnelBinding = yield* ManagedTunnelBinding.ManagedTunnel();
    const analyticsAccountId = yield* observability.analyticsToken.accountId;
    const analyticsTokenValue = yield* observability.analyticsToken.value;
    const hyperdriveId = yield* relayHyperdrive.hyperdriveId;
    const { database: planetscaleDatabase, branch: planetscaleBranch } =
      yield* RelayDb.PlanetscaleDatabase;
    const planetscaleOrganization = yield* planetscaleDatabase.organization;
    const planetscaleDatabaseName = yield* planetscaleDatabase.name;
    const planetscaleBranchName = planetscaleBranch
      ? yield* planetscaleBranch.name
      : yield* planetscaleDatabase.defaultBranch;
    // A read-only service token; stages without one skip the CPU reading.
    const planetscaleMetricsTokenId = yield* Config.option(
      Config.String("PLANETSCALE_METRICS_TOKEN_ID"),
    );
    const planetscaleMetricsToken = yield* Config.option(
      Config.Redacted("PLANETSCALE_METRICS_TOKEN"),
    );
    // Keep Worker custom-domain reconciliation ordered after API zone provisioning.
    yield* yield* relayApiZone.zoneId;
    const managedEndpointDnsBinding = yield* Cloudflare.DNS.ReadWriteDns(managedEndpointZone);
    const managedEndpointZoneName = yield* managedEndpointZone.name;
    const managedEndpointCleanupMode = yield* RelayConfiguration.managedEndpointCleanupModeConfig;
    const legacyManagedEndpointCleanupMode =
      yield* RelayConfiguration.legacyManagedEndpointCleanupModeConfig;
    const legacyTunnelGraceMinutes = Option.getOrUndefined(
      yield* RelayConfiguration.legacyTunnelGraceMinutesConfig,
    );
    // Endpoint keys and their hashes differ by stage, including in shared accounts.
    const hookRateLimit = yield* Cloudflare.RateLimit("HOOK_RATE_LIMIT", {
      namespaceId: 1001,
      simple: {
        limit: HookForwarder.RELAY_HOOK_RATE_LIMIT.limit,
        period: HookForwarder.RELAY_HOOK_RATE_LIMIT.periodSeconds,
      },
    });
    const hookEndpointRateLimit = yield* Cloudflare.RateLimit("HOOK_ENDPOINT_RATE_LIMIT", {
      namespaceId: 1002,
      simple: {
        limit: HookForwarder.RELAY_HOOK_ENDPOINT_RATE_LIMIT.limit,
        period: HookForwarder.RELAY_HOOK_ENDPOINT_RATE_LIMIT.periodSeconds,
      },
    });
    const hookInboxes = yield* HookInboxObject.HookInboxObject;
    const activityAccounts = yield* ActivityAccountObject.ActivityAccountObject.from(Activity);
    const permissionWatermarks =
      yield* PermissionWatermarkObject.PermissionWatermarkObject.from(Activity);
    const executionContext = yield* Cloudflare.Workers.WorkerExecutionContext;
    const pushTokenOwners = yield* PushTokenOwnerObject.PushTokenOwnerObject.from(Activity);
    const activityShadowPercent = yield* RelayConfiguration.activityShadowPercentConfig;
    const activityObjectsPercent = yield* RelayConfiguration.activityObjectsPercentConfig;
    const { isEnabled: presenceEnabled } = yield* RelayConfiguration.presenceConfig;
    const mobileTelemetryRateLimit = yield* Cloudflare.RateLimit("MOBILE_TELEMETRY_RATE_LIMIT", {
      namespaceId: 1003,
      simple: {
        limit: MobileTelemetry.MOBILE_TELEMETRY_RATE_LIMIT.limit,
        period: MobileTelemetry.MOBILE_TELEMETRY_RATE_LIMIT.periodSeconds,
      },
    });
    const hostRequestCreateRateLimit = yield* Cloudflare.RateLimit(
      "HOST_REQUEST_CREATE_RATE_LIMIT",
      {
        namespaceId: 1004,
        simple: {
          limit: HostRequests.HOST_REQUEST_CREATE_RATE_LIMIT.limit,
          period: HostRequests.HOST_REQUEST_CREATE_RATE_LIMIT.periodSeconds,
        },
      },
    );
    const agentActivityPublishRateLimit = yield* Cloudflare.RateLimit(
      "AGENT_ACTIVITY_PUBLISH_RATE_LIMIT",
      {
        namespaceId: 1005,
        simple: {
          limit: AGENT_ACTIVITY_PUBLISH_RATE_LIMIT.limit,
          period: AGENT_ACTIVITY_PUBLISH_RATE_LIMIT.periodSeconds,
        },
      },
    );
    const mobileSourceMaps = yield* Cloudflare.R2.ReadBucket(observability.mobileSourceMaps);
    const mobileTelemetryToken = yield* observability.mobileTelemetryIngestToken.token;
    const mobileTracesUrl = yield* observability.traces.otelTracesEndpoint;
    const mobileTracesDataset = yield* observability.traces.name;
    const mobileLogsUrl = yield* observability.mobileLogs.otelLogsEndpoint;
    const mobileLogsDataset = yield* observability.mobileLogs.name;
    const mobileMetricsUrl = yield* observability.mobileMetrics.otelMetricsEndpoint;
    const mobileMetricsDataset = yield* observability.mobileMetrics.name;

    const alchemyRuntimeContext: Alchemy.BaseRuntimeContext = yield* Cloudflare.Worker;

    // Every stage sends from the production subdomain; only production owns it.
    const accountEmailSender = AccountEmails.accountEmailSender(relayApiZoneName);
    if (stage === MANAGED_ENDPOINT_ZONE_OWNER_STAGE) {
      yield* Cloudflare.Email.SendingSubdomain("AccountEmailDomain", {
        zoneId: relayApiZone.zoneId,
        name: accountEmailSender.domain,
        previewEnabled: false,
      });
    }
    const accountEmail = yield* Cloudflare.Email.Send(
      yield* Cloudflare.Email.SendEmail("ACCOUNT_EMAIL", {
        allowedSenderAddresses: [accountEmailSender.address],
      }),
    );

    const loadSettings = Effect.gen(function* () {
      return RelayConfiguration.RelayConfiguration.of({
        relayIssuer: relayPublicOrigin,
        ...(fcmServiceAccount ? { fcmServiceAccount } : {}),
        apns: apnsCredentials,
        apnsDeliveryJobSigningSecret: yield* apnsDeliveryJobSigningSecret,
        clerkSecretKey,
        clerkPublishableKey,
        clerkJwtAudience,
        ...(clerkWebhookSigningSecret ? { clerkWebhookSigningSecret } : {}),
        cloudMintPrivateKey: yield* cloudMintPrivateKey,
        cloudMintPublicKey: yield* cloudMintPublicKey,
        managedEndpointBaseDomain: yield* managedEndpointZoneName,
        managedEndpointNamespace: stage,
        managedEndpointCleanupMode,
        legacyManagedEndpointCleanupMode,
        ...(legacyTunnelGraceMinutes === undefined ? {} : { legacyTunnelGraceMinutes }),
        managedEndpointConnectorTokenKey: yield* connectorTokenKey,
        activityShadowPercent,
        activityObjectsPercent,
        presenceEnabled,
        ...(t3ChatLinkSecret
          ? { t3Chat: { baseUrl: t3ChatBaseUrl, linkSecret: t3ChatLinkSecret } }
          : {}),
      });
    });

    const inboxCall =
      <A>(operation: HookInbox.HookInboxError["operation"], endpointKey: string) =>
      (effect: Effect.Effect<A, never, Alchemy.RuntimeContext>) =>
        effect.pipe(
          Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
          Effect.catchCause((cause) =>
            Effect.fail(
              new HookInbox.HookInboxError({
                operation,
                endpointKey,
                cause: Cause.squash(cause),
              }),
            ),
          ),
        );
    const layerHookInbox = Layer.succeed(HookInbox.HookInbox, {
      hold: Effect.fn("HookInbox.hold")(function ({ endpointKey, baseUrl, hook }) {
        return hookInboxes
          .getByName(endpointKey)
          .hold(hook, baseUrl)
          .pipe(inboxCall("hold", endpointKey));
      }),
      wake: Effect.fn("HookInbox.wake")(function ({ endpointKey, baseUrl }) {
        return hookInboxes
          .getByName(endpointKey)
          .wake(baseUrl)
          .pipe(inboxCall("wake", endpointKey));
      }),
      clear: Effect.fn("HookInbox.clear")(function ({ endpointKey }) {
        return hookInboxes.getByName(endpointKey).clear().pipe(inboxCall("clear", endpointKey));
      }),
    });

    const activityCall =
      (operation: ActivityObjects.ActivityObjectError["operation"]) =>
      <A>(effect: Effect.Effect<A, never, Alchemy.RuntimeContext>) =>
        effect.pipe(
          Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
          Effect.catchCause((cause) =>
            Effect.fail(
              new ActivityObjects.ActivityObjectError({ operation, cause: Cause.squash(cause) }),
            ),
          ),
        );
    // Objects stay where they are first called from. Keep them next to the relay.
    const nearRelay = { locationHint: "wnam" } as const;
    const accountObject = (userId: string) => activityAccounts.getByName(userId, nearRelay);
    const layerActivityObjects = Layer.succeed(ActivityObjects.ActivityObjects, {
      applyCopy: Effect.fn("ActivityObjects.applyCopy")(({ userId, copy }) =>
        accountObject(userId).applyCopy(userId, copy).pipe(activityCall("apply-copy")),
      ),
      observePublish: Effect.fn("ActivityObjects.observePublish")(({ userId, observation }) =>
        accountObject(userId).observePublish(observation).pipe(activityCall("observe-publish")),
      ),
      advanceWatermark: Effect.fn("ActivityObjects.advanceWatermark")((watermark) =>
        permissionWatermarks
          .getByName(PermissionWatermarkObject.WATERMARK_OBJECT_NAME, nearRelay)
          .advance(watermark)
          .pipe(activityCall("advance-watermark")),
      ),
      publish: Effect.fn("ActivityObjects.publish")(({ userId, publish }) =>
        accountObject(userId).publish(publish).pipe(activityCall("publish")),
      ),
      registerDevice: Effect.fn("ActivityObjects.registerDevice")(({ userId, registration }) =>
        accountObject(userId).registerDevice(registration).pipe(activityCall("register-device")),
      ),
      registerLiveActivity: Effect.fn("ActivityObjects.registerLiveActivity")(
        ({ userId, deviceId, activityPushToken }) =>
          accountObject(userId)
            .registerLiveActivity({ deviceId, activityPushToken })
            .pipe(activityCall("register-live-activity")),
      ),
      unregisterDevice: Effect.fn("ActivityObjects.unregisterDevice")(({ userId, deviceId }) =>
        accountObject(userId).unregisterDevice(deviceId).pipe(activityCall("unregister-device")),
      ),
      readAccount: Effect.fn("ActivityObjects.readAccount")(({ userId }) =>
        accountObject(userId).read().pipe(activityCall("read-account")),
      ),
      openPresence: Effect.fn("ActivityObjects.openPresence")(({ userId, visitor, request }) =>
        accountObject(userId)
          .fetch(
            request.modify({
              headers: Headers.fromInput({
                upgrade: "websocket",
                // The object must not see the client's token, only who the relay says it is.
                ...(request.headers["sec-websocket-protocol"] !== undefined
                  ? { "sec-websocket-protocol": RELAY_PRESENCE_PROTOCOL }
                  : {}),
                [PRESENCE_VISITOR_HEADER]: encodePresenceVisitor(visitor),
              }),
            }),
          )
          .pipe(Effect.orDie, activityCall("open-presence")),
      ),
      hostRequestsChanged: Effect.fn("ActivityObjects.hostRequestsChanged")(({ userId }) =>
        accountObject(userId).hostRequestsChanged().pipe(activityCall("host-requests-changed")),
      ),
      claimToken: Effect.fn("ActivityObjects.claimToken")(function* (input) {
        const { platform, kind, token } = input.token;
        const digest = yield* tokenDigest(platform, kind, token);
        return yield* pushTokenOwners
          .getByName(digest, nearRelay)
          .claim({ holder: NO_OBJECT, registeredAt: input.registeredAt })
          .pipe(activityCall("claim-token"));
      }),
    });
    const layerActivityBackground = Layer.succeed(ActivityShadow.ActivityBackground, {
      run: Effect.fnUntraced(function* (work: Effect.Effect<void>) {
        yield* executionContext
          .waitUntil(work)
          .pipe(Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext));
      }),
    });

    const layerConfig = Layer.effect(RelayConfiguration.RelayConfiguration, loadSettings);
    const layerDb = Layer.succeed(RelayDb.RelayDb, db);
    const layerCloudflareClients = ManagedEndpointProvider.layerCloudflareClients(
      managedEndpointTunnelBinding,
      managedEndpointDnsBinding,
      alchemyRuntimeContext,
    );
    const layerApnsQueueSender = Layer.succeed(
      ApnsDeliveryQueue.ApnsDeliveryQueueSender,
      ApnsDeliveryQueue.ApnsDeliveryQueueSender.of({
        send: Effect.fn("ApnsDeliveryQueueSender.send")(
          function* (body) {
            return yield* apnsDeliveryQueueSender.send(body);
          },
          Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
        ),
      }),
    );
    const layerFcmQueueSender = Layer.succeed(
      FcmDeliveryQueueSender.FcmDeliveryQueueSender,
      FcmDeliveryQueueSender.FcmDeliveryQueueSender.of({
        send: Effect.fn("FcmDeliveryQueueSender.send")(
          function* (body) {
            return yield* fcmDeliveryQueueSender.send(body);
          },
          Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
        ),
      }),
    );
    const layerTunnelReleaseQueueSender = Layer.succeed(
      ManagedEndpointReleaseQueue.ManagedEndpointReleaseQueueSender,
      ManagedEndpointReleaseQueue.ManagedEndpointReleaseQueueSender.of({
        sendBatch: Effect.fn("ManagedEndpointReleaseQueueSender.sendBatch")(
          function* (jobs) {
            // Cloudflare accepts at most 100 messages per sendBatch call.
            yield* Effect.forEach(
              Arr.chunksOf(jobs, 100),
              (chunk) => tunnelReleaseQueueSender.sendBatch(chunk.map((body) => ({ body }))),
              { discard: true },
            );
          },
          Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
        ),
      }),
    );
    const layerAccountEmails = AccountEmails.layer({
      from: accountEmailSender.address,
      send: (message) =>
        accountEmail
          .send(message)
          .pipe(Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext)),
    });

    const layerRuntime = RelayRuntime.layerRelayRuntime.pipe(
      Layer.provideMerge(
        layerCloudflareClients.pipe(
          Layer.provide(CloudflareApiPause.layer),
          Layer.provide(RelayRuntime.layerWebcrypto),
        ),
      ),
      Layer.provideMerge(
        Layer.mergeAll(
          layerHookInbox,
          layerActivityObjects,
          layerActivityBackground,
          layerAccountEmails,
          layerApnsQueueSender,
          layerFcmQueueSender,
          layerTunnelReleaseQueueSender,
          SharedCache.layerCloudflare(relayPublicOrigin),
        ),
      ),
      Layer.provideMerge(
        IdentityProvider.layerClerk.pipe(
          Layer.provide(ClerkHttpClient.layer),
          Layer.provide(RelayRuntime.layerWebcrypto),
        ),
      ),
      Layer.provideMerge(layerDb),
      Layer.provideMerge(layerConfig),
    );

    // Fails open: a limiter outage must not drop webhooks or app telemetry.
    const allowWith =
      (
        limiter: typeof hookRateLimit,
        failedOpenAttribute = "relay.hook.rate_limiter_failed_open",
      ) =>
      (key: string): Effect.Effect<boolean> =>
        limiter.limit({ key }).pipe(
          Effect.map((result) => result.success),
          Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
          Effect.catch((error) =>
            Effect.logWarning("Rate limiter unavailable", { error: error.message }).pipe(
              Effect.andThen(Effect.annotateCurrentSpan({ [failedOpenAttribute]: true })),
              Effect.as(true),
            ),
          ),
        );
    const layerHookRateLimiter = Layer.succeed(HookForwarder.HookRateLimiter, {
      allowHook: allowWith(hookRateLimit),
      allowEndpoint: allowWith(hookEndpointRateLimit),
    });
    const layerHostRequestRateLimiter = Layer.succeed(HostRequests.HostRequestRateLimiter, {
      allowCreate: allowWith(
        hostRequestCreateRateLimit,
        "relay.host_requests.rate_limiter_failed_open",
      ),
    });
    const layerAgentActivityPublishRateLimiter = Layer.succeed(
      AgentActivityPublisher.AgentActivityPublishRateLimiter,
      {
        allow: allowWith(
          agentActivityPublishRateLimit,
          "relay.agent_activity.rate_limiter_failed_open",
        ),
      },
    );

    // `fetch` rebuilds its layers per request; the source map cache must outlive one.
    const mobileSourceMapLookups = yield* MobileTelemetry.SourceMaps.pipe(
      Effect.provide(MobileTelemetry.layerSourceMaps),
      Effect.provideService(MobileTelemetry.SourceMapObjects, {
        get: (key) =>
          mobileSourceMaps.get(key).pipe(
            Effect.map((object) =>
              object === null
                ? undefined
                : {
                    size: object.size,
                    text: object.text().pipe(
                      Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
                      Effect.mapError(
                        (cause) => new MobileTelemetry.SourceMapObjectError({ key, cause }),
                      ),
                    ),
                  },
            ),
            Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
            Effect.mapError((cause) => new MobileTelemetry.SourceMapObjectError({ key, cause })),
          ),
      }),
    );
    const layerMobileTelemetry = MobileTelemetry.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.effect(
            MobileTelemetry.MobileTelemetrySettings,
            Effect.gen(function* () {
              return MobileTelemetry.MobileTelemetrySettings.of({
                axiomToken: yield* mobileTelemetryToken,
                destinations: {
                  traces: { url: yield* mobileTracesUrl, dataset: yield* mobileTracesDataset },
                  logs: { url: yield* mobileLogsUrl, dataset: yield* mobileLogsDataset },
                  metrics: { url: yield* mobileMetricsUrl, dataset: yield* mobileMetricsDataset },
                },
              });
            }),
          ),
          Layer.succeed(MobileTelemetry.MobileTelemetryRateLimiter, {
            allow: allowWith(
              mobileTelemetryRateLimit,
              "relay.mobile_telemetry.rate_limiter_failed_open",
            ),
          }),
          Layer.succeed(MobileTelemetry.SourceMaps, mobileSourceMapLookups),
        ),
      ),
    );

    const layerApp = RelayRuntime.layerRelayHttpApp.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerHostRequestRateLimiter,
          layerAgentActivityPublishRateLimiter,
          layerHookRateLimiter,
          layerMobileTelemetry,
        ),
      ),
      Layer.provide(layerRuntime),
    );

    yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
      apnsDeliveryQueue,
      {
        batchSize: 10,
        maxRetries: 5,
        maxWaitTime: "5 seconds",
        retryDelay: "30 seconds",
        deadLetterQueue: apnsDeliveryDeadLetterQueue.queueName as unknown as string,
      },
      (stream) =>
        Effect.flatMap(ApnsDeliveries.ApnsDeliveries, (deliveries) =>
          deliveries.processBatch(stream),
        ).pipe(Effect.provide(layerRuntime)),
    );

    yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
      fcmDeliveryQueue,
      {
        // Larger batches put a device's bursts of jobs together so stale ones can be skipped.
        batchSize: 100,
        maxRetries: 5,
        maxWaitTime: "1 second",
        retryDelay: "30 seconds",
        deadLetterQueue: fcmDeliveryDeadLetterQueue.queueName as unknown as string,
      },
      (stream) => FcmDeliveryQueueConsumer.processBatch(stream).pipe(Effect.provide(layerRuntime)),
    );

    yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
      tunnelReleaseQueue,
      {
        batchSize: 20,
        // Each consumer deletes ~3 tunnels a second; three keep Cloudflare calls well under the
        // account limit while one sweep's 500 jobs drain in about a minute.
        maxConcurrency: 3,
        maxRetries: ManagedEndpointReleaseQueue.RELEASE_MAX_RETRIES,
        maxWaitTime: "5 seconds",
        retryDelay: "60 seconds",
        deadLetterQueue: tunnelReleaseDeadLetterQueue,
      },
      (stream) =>
        ManagedEndpointReleaseQueue.processBatch(stream).pipe(Effect.provide(layerRuntime)),
    );

    // Tunnel cleanup lists a little every minute: deletions follow the 5 minute grace closely and
    // each sweep stays short.
    yield* Cloudflare.Workers.cron("* * * * *", () =>
      RelayRuntime.runRelayCronTunnelReaper.pipe(
        Effect.withSpan("relay.cron.tunnel_reaper"),
        Observability.withSchemaErrorSpanAttributes,
        Effect.provide(layerRuntime),
      ),
    );

    yield* Cloudflare.Workers.cron("* * * * *", () =>
      RelayRuntime.runRelayCronPermissionFeed.pipe(
        Effect.withSpan("relay.cron.permission_feed"),
        Observability.withSchemaErrorSpanAttributes,
        Effect.provide(layerRuntime),
      ),
    );

    yield* Cloudflare.Workers.cron("*/5 * * * *", () =>
      Effect.all(
        [
          RelayRuntime.runRelayCronPrune,
          RelayRuntime.runRelayCronAccountDeletions,
          Effect.gen(function* () {
            const planetscale =
              Option.isSome(planetscaleMetricsTokenId) && Option.isSome(planetscaleMetricsToken)
                ? {
                    organization: yield* planetscaleOrganization,
                    database: yield* planetscaleDatabaseName,
                    branch: yield* planetscaleBranchName,
                    tokenId: planetscaleMetricsTokenId.value,
                    token: planetscaleMetricsToken.value,
                  }
                : undefined;
            yield* DatabaseHealth.sample({
              planetscale,
              hyperdrive: Effect.all({
                accountId: analyticsAccountId,
                apiToken: analyticsTokenValue,
                configId: hyperdriveId,
              }),
            });
          }).pipe(Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext)),
          RelayRuntime.runRelayCronIdleLiveActivities,
        ],
        { concurrency: 5, discard: true },
      ).pipe(
        Effect.withSpan("relay.cron.prune_expired_state"),
        Observability.withSchemaErrorSpanAttributes,
        Effect.provide(layerRuntime),
      ),
    );

    // Tags every request span with the deployed version, so errors split cleanly across deploys.
    const fetch = RelayRuntime.makeRelayHttpEffect(layerApp).pipe(
      Effect.map((handleRequest) =>
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (!Presence.isPresenceRequest(request)) return yield* handleRequest;
          return yield* Presence.handlePresence.pipe(Effect.provide(layerRuntime));
        }),
      ),
      Effect.map((handle) =>
        Effect.flatMap(versionMetadata, ({ id, tag }) =>
          handle.pipe(
            Effect.annotateSpans({
              "cloudflare.script_version.id": id,
              "cloudflare.script_version.tag": tag,
            }),
          ),
        ),
      ),
    );

    return { fetch };
  }).pipe(
    Effect.provide(
      Layer.empty.pipe(
        Layer.provideMerge(Cloudflare.Hyperdrive.ConnectBinding),
        Layer.provideMerge(Cloudflare.Workers.CronEventSourceLive),
        Layer.provideMerge(Cloudflare.Queues.WriteQueueBinding),
        Layer.provideMerge(Cloudflare.Queues.EventSourceLive),
        Layer.provideMerge(ManagedTunnelBinding.ManagedTunnelBinding),
        Layer.provideMerge(Cloudflare.DNS.ReadWriteDnsHttp),
        Layer.provideMerge(Cloudflare.Workers.RateLimitBinding),
        Layer.provideMerge(Cloudflare.Workers.VersionMetadataBinding),
        Layer.provideMerge(Cloudflare.R2.ReadBucketBinding),
        Layer.provideMerge(Cloudflare.Email.SendBinding),
        Layer.provideMerge(HookInboxObject.layer),
        // Disable the duplicate runtime span; ours applies route/header/token redaction and rejects sender traceparent.
        Layer.provideMerge(
          Alchemy.Telemetry.layer(Layer.succeed(HttpMiddleware.TracerDisabledWhen)(() => true)),
        ),
        Layer.provideMerge(
          Layer.unwrap(
            Effect.map(RelayObservability, (observability) =>
              Axiom.Telemetry({
                serviceName: "t3code-relay",
                token: observability.workerIngestToken,
                traces: observability.traces,
              }),
            ),
          ),
        ),
      ),
    ),
  ),
);

export default layer;
