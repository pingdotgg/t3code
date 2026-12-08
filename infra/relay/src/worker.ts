import * as Alchemy from "alchemy";
import * as Axiom from "@alchemy.run/axiom";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle/Postgres";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as Etag from "effect/http/Etag";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiScalar from "effect/http-api/HttpApiScalar";

import { RelayApi } from "@t3tools/contracts/relay";
import { EnvironmentWakeRpcs } from "@t3tools/contracts/sandbox";

import {
  RELAY_HTTP_ROUTER_CONFIG,
  traceRelayHttpRequestWith,
  withoutCapturedParentSpan,
} from "./http/Api.ts";
import * as CloudMintSigner from "./auth/CloudMintSigner.ts";
import * as RelayHttpApi from "./http/Api.ts";
import { ManagedEndpointZone, RelayApiZone, RelayDeploymentConfig } from "./zone.ts";
import {
  MANAGED_ENDPOINT_ZONE_OWNER_STAGE,
  RELAY_WORKER_OBSERVABILITY,
} from "./deploymentConfig.ts";
import { RelayObservability } from "./observability.ts";
import * as Observability from "./observability.ts";
import * as DeliveryAttempts from "./agentActivity/DeliveryAttempts.ts";
import * as AgentActivityRows from "./agentActivity/AgentActivityRows.ts";
import * as Devices from "./agentActivity/Devices.ts";
import * as DpopProofs from "./auth/DpopProofs.ts";
import * as RelayTokens from "./auth/RelayTokens.ts";
import * as EnvironmentCredentials from "./environments/EnvironmentCredentials.ts";
import * as EnvironmentLinks from "./environments/EnvironmentLinks.ts";
import * as ManagedEndpointAllocations from "./environments/ManagedEndpointAllocations.ts";
import * as LiveActivities from "./agentActivity/LiveActivities.ts";
import * as RelayDb from "./db.ts";
import {
  RelayApnsDeliveryDeadLetterQueue,
  RelayApnsDeliveryQueue,
  RelayFcmDeliveryQueue,
  RelayFcmDeliveryDeadLetterQueue,
  RelaySandboxEnsureDeadLetterQueue,
  RelaySandboxEnsureQueue,
} from "./queues.ts";
import * as WebCrypto from "./WebCrypto.ts";
import * as FcmAssertionSigner from "./agentActivity/FcmAssertionSigner.ts";
import * as FcmClient from "./agentActivity/FcmClient.ts";
import * as FcmDeliveryQueueSender from "./agentActivity/FcmDeliveryQueueSender.ts";
import * as FcmDeliveries from "./agentActivity/FcmDeliveries.ts";
import * as FcmDeliveryQueueConsumer from "./agentActivity/FcmDeliveryQueueConsumer.ts";
import * as RelayConfiguration from "./Config.ts";
import * as AgentActivityPublisher from "./agentActivity/AgentActivityPublisher.ts";
import * as ApnsClient from "./agentActivity/ApnsClient.ts";
import * as ApnsProviderTokens from "./agentActivity/ApnsProviderTokens.ts";
import * as ApnsDeliveryQueue from "./agentActivity/ApnsDeliveryQueue.ts";
import * as ApnsDeliveries from "./agentActivity/ApnsDeliveries.ts";
import * as CloudflareApiPause from "./environments/CloudflareApiPause.ts";
import * as EnvironmentConnector from "./environments/EnvironmentConnector.ts";
import * as EnvironmentLinker from "./environments/EnvironmentLinker.ts";
import * as HostRequests from "./environments/HostRequests.ts";
import * as EnvironmentPublishSignatures from "./environments/EnvironmentPublishSignatures.ts";
import * as EnvironmentWakeClient from "./environments/EnvironmentWakeClient.ts";
import * as ManagedEndpointProvider from "./environments/ManagedEndpointProvider.ts";
import * as ManagedEndpointReaper from "./environments/ManagedEndpointReaper.ts";
import * as ManagedTunnelLimits from "./environments/ManagedTunnelLimits.ts";
import * as T3ChatAccounts from "./t3chat/T3ChatAccounts.ts";
import * as MobileRegistrations from "./agentActivity/MobileRegistrations.ts";
import * as HookForwarder from "./hooks/HookForwarder.ts";
import * as ManagedTunnelBinding from "./environments/ManagedTunnelBinding.ts";
import * as AccountDeletion from "./accounts/AccountDeletion.ts";
import * as AccountEmails from "./accounts/AccountEmails.ts";
import * as HeldHooks from "./hooks/HeldHooks.ts";
import * as HookInbox from "./hooks/HookInbox.ts";
import * as HookInboxObject from "./hooks/HookInboxObject.ts";
import * as SandboxEnsureQueue from "./environments/SandboxEnsureQueue.ts";
import * as SandboxWake from "./environments/SandboxWake.ts";
import * as SandboxWakeObject from "./environments/SandboxWakeObject.ts";
import * as MobileTelemetry from "./mobileTelemetry/MobileTelemetry.ts";

const layerWebcrypto = Layer.mergeAll(
  Digest.layerWebCrypto,
  Mac.layerWebCrypto,
  Signature.layerWebCrypto,
).pipe(Layer.provideMerge(SecureRandom.layerWebCrypto));

const layerHttpPlatformNotSupported = Layer.succeed(HttpPlatform.HttpPlatform, {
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

const CloudMintKeyPair = Alchemy.KeyPair("CloudMintKeyPair");
const ApnsDeliveryJobSigningSecret = Alchemy.makeRandom("ApnsDeliveryJobSigningSecret", {
  bytes: 32,
});

export class Api extends Cloudflare.Worker<Api, {}>()("Api") {}

/**
 * The `SandboxWake` RPC Worker another stack deploys (see `infra/plana/sandboxWake.run.ts`), over
 * a service binding. Shared by the Worker and its `SandboxWakeObject`s, so it is declared once.
 */
const layerSandboxWakeBinding = Layer.effect(
  EnvironmentWakeClient.SandboxWakeBinding,
  Effect.gen(function* () {
    const stack = yield* Config.option(Config.NonEmptyString("RELAY_SANDBOX_WAKE_STACK"));
    if (Option.isNone(stack)) return Option.none();
    const runtimeContext: Alchemy.BaseRuntimeContext = yield* Cloudflare.Worker;
    const fetchWakeWorker = yield* Cloudflare.Workers.Fetch(
      yield* Cloudflare.Worker.ref("SandboxWake", { stack: stack.value }),
    );
    const protocol = RpcClient.layerProtocolHttp({ url: "http://sandbox-wake/" }).pipe(
      Layer.provide(RpcSerialization.layerNdjson),
      Layer.provide(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            fetchWakeWorker(request).pipe(
              Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
              Effect.mapError((reason) => new HttpClientError.HttpClientError({ reason })),
            ),
          ),
        ),
      ),
    );
    // A fresh client per call: Cloudflare refuses I/O objects made during another request.
    const call = <A, E>(
      use: (client: EnvironmentWakeClient.EnvironmentWakeRpcClient) => Effect.Effect<A, E>,
    ) =>
      RpcClient.make(EnvironmentWakeRpcs).pipe(
        Effect.flatMap(use),
        Effect.provide(protocol),
        Effect.scoped,
      );
    return Option.some<EnvironmentWakeClient.EnvironmentWakeRpcInvoker>({
      retainIdleTunnel: (target) => call((client) => client.retainIdleTunnel(target)),
      ensureSandbox: (request) => call((client) => client.ensureSandbox(request)),
      restartSandbox: (request) => call((client) => client.restartSandbox(request)),
      deleteSandbox: (request) => call((client) => client.deleteSandbox(request)),
      keepSandboxAwake: (request) => call((client) => client.keepSandboxAwake(request)),
    });
  }).pipe(Effect.orDie),
);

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
    const cloudMintKeyPair = yield* CloudMintKeyPair;
    const relayApiZone = yield* RelayApiZone;
    const managedEndpointZone = yield* ManagedEndpointZone;
    const randomApnsDeliveryJobSigningSecret = yield* ApnsDeliveryJobSigningSecret;
    const observability = yield* RelayObservability;

    const apnsEnabled = yield* Config.Boolean("APNS_ENABLED").pipe(Config.withDefault(true));
    const apnsCredentials = apnsEnabled
      ? {
          environment: yield* Config.schema(RelayConfiguration.ApnsEnvironment, "APNS_ENVIRONMENT"),
          teamId: yield* Config.String("APNS_TEAM_ID"),
          keyId: yield* Config.String("APNS_KEY_ID"),
          bundleId: yield* Config.String("APNS_BUNDLE_ID"),
          privateKey: yield* Config.Redacted("APNS_PRIVATE_KEY"),
        }
      : null;
    const fcmServiceAccount = Option.getOrUndefined(
      Option.filter(
        yield* Config.option(Config.Redacted("FCM_SERVICE_ACCOUNT")),
        (value) => Redacted.value(value).trim().length > 0,
      ),
    );
    const apnsDeliveryJobSigningSecret = yield* randomApnsDeliveryJobSigningSecret;
    const apnsDeliveryQueueSender = yield* Cloudflare.Queues.WriteQueue(apnsDeliveryQueue);
    const fcmDeliveryQueueSender = yield* Cloudflare.Queues.WriteQueue(fcmDeliveryQueue);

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
    const sandboxWakeBinding = yield* EnvironmentWakeClient.SandboxWakeBinding;
    const sandboxWakeObjects = yield* SandboxWakeObject.SandboxWakeObject;
    const environmentWakeClient = Option.isSome(sandboxWakeBinding)
      ? EnvironmentWakeClient.layerRpc(sandboxWakeBinding.value)
      : EnvironmentWakeClient.layerNoop;
    const sandboxEnsureQueues = Option.isSome(sandboxWakeBinding)
      ? Option.some({
          queue: yield* RelaySandboxEnsureQueue,
          deadLetterQueue: yield* RelaySandboxEnsureDeadLetterQueue,
        })
      : Option.none();
    const sandboxEnsureQueueSender = Option.isSome(sandboxEnsureQueues)
      ? Option.some(yield* Cloudflare.Queues.WriteQueue(sandboxEnsureQueues.value.queue))
      : Option.none();

    const cloudMintPrivateKey = yield* cloudMintKeyPair.privateKey;
    const cloudMintPublicKey = yield* cloudMintKeyPair.publicKey;
    const hyperdrive = yield* Cloudflare.Hyperdrive.Connect(yield* RelayDb.RelayHyperdrive);
    // Named statements collide behind Hyperdrive transaction pooling (Effect-TS/effect#8320); use unnamed statements.
    const db = yield* Drizzle.Postgres(hyperdrive.connectionString, {
      client: { prepare: false },
    });

    const managedEndpointTunnelBinding = yield* ManagedTunnelBinding.ManagedTunnel();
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
    const layerSandboxWake = Option.isSome(sandboxWakeBinding)
      ? Layer.succeed(SandboxWake.SandboxWake, {
          awaitReady: Effect.fn("SandboxWake.awaitReady")(function (target, wait) {
            return sandboxWakeObjects
              .getByName(target.userId)
              .awaitReady(target, Duration.toMillis(wait))
              .pipe(
                Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
                Effect.catchCause((cause) =>
                  Effect.logWarning("Sandbox wake object call failed", { cause }).pipe(
                    Effect.as({ status: "failed" as const, reason: "wake_failed" as const }),
                  ),
                ),
              );
          }),
        })
      : SandboxWake.layerNoop;
    const layerSandboxEnsureQueue = Option.isSome(sandboxEnsureQueueSender)
      ? Layer.succeed(SandboxEnsureQueue.SandboxEnsureQueue, {
          send: Effect.fn("SandboxEnsureQueue.send")(
            function* (job) {
              return yield* sandboxEnsureQueueSender.value.send(job);
            },
            Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
          ),
        })
      : Layer.empty;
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

    const layerRuntime = Layer.empty.pipe(
      Layer.provideMerge(MobileRegistrations.layer),
      Layer.provideMerge(AgentActivityPublisher.layer),
      Layer.provideMerge(EnvironmentConnector.layer),
      Layer.provideMerge(
        HostRequests.layer.pipe(
          Layer.provideMerge(EnvironmentLinker.layer),
          Layer.provideMerge(
            Layer.mergeAll(HostRequests.layerStore, HostRequests.layerClerkAccountAddresses),
          ),
        ),
      ),
      Layer.provideMerge(
        Layer.mergeAll(
          EnvironmentPublishSignatures.layer,
          ManagedEndpointReaper.layer,
          HeldHooks.layer,
          AccountDeletion.layer.pipe(
            Layer.provide(
              AccountEmails.layer({
                from: accountEmailSender.address,
                send: (message) =>
                  accountEmail
                    .send(message)
                    .pipe(Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext)),
              }),
            ),
          ),
        ),
      ),
      Layer.provideMerge(
        ManagedEndpointProvider.layerCloudflareBindings(
          managedEndpointTunnelBinding,
          managedEndpointDnsBinding,
          alchemyRuntimeContext,
        ),
      ),
      Layer.provideMerge(DpopProofs.layer),
      Layer.provideMerge(ApnsDeliveries.layer),
      Layer.provideMerge(
        FcmDeliveries.layer.pipe(
          Layer.provide(
            Layer.succeed(FcmDeliveryQueueSender.FcmDeliveryQueueSender, {
              send: Effect.fn("FcmDeliveryQueueSender.send")(
                function* (body) {
                  return yield* fcmDeliveryQueueSender.send(body);
                },
                Effect.provideService(Alchemy.RuntimeContext, alchemyRuntimeContext),
              ),
            }),
          ),
          Layer.provideMerge(
            FcmClient.layer.pipe(
              Layer.provide(FcmAssertionSigner.layer),
              Layer.provide(
                Layer.succeed(WebCrypto.WebCrypto, { subtle: globalThis.crypto.subtle }),
              ),
            ),
          ),
        ),
      ),
      Layer.provideMerge(ApnsClient.layer.pipe(Layer.provideMerge(ApnsProviderTokens.layer))),
      Layer.provideMerge(
        ApnsDeliveryQueue.layerCloudflareQueues(apnsDeliveryQueueSender, alchemyRuntimeContext),
      ),
      Layer.provideMerge(
        Layer.mergeAll(
          AgentActivityRows.layer,
          Devices.layer,
          layerHookInbox,
          layerSandboxWake,
          layerSandboxEnsureQueue,
        ),
      ),
      Layer.provideMerge(EnvironmentCredentials.layer),
      Layer.provideMerge(
        Layer.mergeAll(
          CloudflareApiPause.layer,
          EnvironmentLinks.layer,
          environmentWakeClient,
          ManagedEndpointAllocations.layer,
          ManagedTunnelLimits.layer,
        ),
      ),
      Layer.provideMerge(Layer.mergeAll(LiveActivities.layer, T3ChatAccounts.layer)),
      Layer.provideMerge(DeliveryAttempts.layer),
      Layer.provideMerge(RelayTokens.layer.pipe(Layer.provideMerge(CloudMintSigner.layer))),
      Layer.provideMerge(
        RelayDb.RelayTransactions.layer.pipe(
          Layer.provideMerge(Layer.succeed(RelayDb.RelayDb, db)),
        ),
      ),
      Layer.provideMerge(Layer.effect(RelayConfiguration.RelayConfiguration, loadSettings)),
      Layer.provideMerge(layerWebcrypto),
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

    const layerMobileTelemetryApi = yield* Effect.gen(function* () {
      const { mobile, relay } = observability;
      if (mobile === undefined || relay === undefined) return MobileTelemetry.layerDisabledApi;

      const mobileSourceMaps = yield* Cloudflare.R2.ReadBucket(observability.mobileSourceMaps);
      const mobileTelemetryToken = yield* mobile.mobileTelemetryIngestToken.token;
      const mobileTracesUrl = yield* relay.traces.otelTracesEndpoint;
      const mobileTracesDataset = yield* relay.traces.name;
      const mobileLogsUrl = yield* mobile.mobileLogs.otelLogsEndpoint;
      const mobileLogsDataset = yield* mobile.mobileLogs.name;
      const mobileMetricsUrl = yield* mobile.mobileMetrics.otelMetricsEndpoint;
      const mobileMetricsDataset = yield* mobile.mobileMetrics.name;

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

      return MobileTelemetry.layerApi.pipe(Layer.provide(layerMobileTelemetry));
    });

    const layerApp = Layer.mergeAll(
      layerRelayApi.pipe(Layer.provide(layerHostRequestRateLimiter)),
      HookForwarder.layerApi.pipe(
        Layer.provide(HookForwarder.layer),
        Layer.provide(layerHookRateLimiter),
      ),
      layerMobileTelemetryApi,
      AccountDeletion.layerApi,
    ).pipe(
      Layer.provideMerge(RelayHttpApi.layerClientAuth),
      Layer.provideMerge(RelayHttpApi.layerDpopClientAuth),
      Layer.provideMerge(RelayHttpApi.layerEnvironmentAuth),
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
        batchSize: 10,
        maxRetries: 5,
        maxWaitTime: "1 second",
        retryDelay: "30 seconds",
        deadLetterQueue: fcmDeliveryDeadLetterQueue.queueName as unknown as string,
      },
      (stream) =>
        stream.pipe(
          Stream.withSpan("relay.fcm_delivery_queue.process_batch"),
          Stream.runForEach(FcmDeliveryQueueConsumer.processMessage),
          Effect.provide(layerRuntime),
        ),
    );

    if (Option.isSome(sandboxEnsureQueues)) {
      yield* Cloudflare.Queues.consumeQueueMessages<unknown>(
        sandboxEnsureQueues.value.queue,
        {
          batchSize: 10,
          maxRetries: 5,
          maxWaitTime: "1 second",
          retryDelay: "30 seconds",
          deadLetterQueue: sandboxEnsureQueues.value.deadLetterQueue.queueName as unknown as string,
        },
        (stream) =>
          stream.pipe(
            Stream.withSpan("relay.sandbox_ensure_queue.process_batch"),
            Stream.runForEach(SandboxEnsureQueue.processMessage),
            Effect.provide(layerRuntime),
          ),
      );
    }

    yield* Cloudflare.Workers.cron("*/5 * * * *", () =>
      Effect.all(
        [
          DpopProofs.DpopProofReplay.pipe(
            Effect.flatMap((dpopProofs) => dpopProofs.pruneExpired),
            Effect.andThen(
              Effect.all([AgentActivityRows.AgentActivityRows, DateTime.now]).pipe(
                Effect.flatMap(([activityRows, now]) =>
                  activityRows.pruneTerminal({
                    updatedBefore: DateTime.formatIso(DateTime.subtract(now, { minutes: 30 })),
                  }),
                ),
              ),
            ),
            Effect.andThen(
              DeliveryAttempts.DeliveryAttempts.pipe(
                Effect.flatMap((attempts) => attempts.pruneExpired),
              ),
            ),
            Effect.andThen(
              HostRequests.HostRequests.pipe(Effect.flatMap((requests) => requests.pruneExpired)),
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : Effect.logWarning("Failed to prune expired relay state", { cause }),
            ),
          ),
          AccountDeletion.AccountDeletion.pipe(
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
          ),
          ManagedEndpointReaper.ManagedEndpointReaper.pipe(
            Effect.flatMap((reaper) => reaper.sweep.pipe(Effect.timeout("2 minutes"))),
            Effect.tap((result) =>
              result.scanned > 0
                ? Effect.logInfo("Finished managed tunnel cleanup", result)
                : Effect.void,
            ),
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : Effect.logWarning("Failed to clean up inactive managed tunnels", { cause }),
            ),
          ),
          AgentActivityPublisher.AgentActivityPublisher.pipe(
            Effect.flatMap((publisher) => publisher.endIdleLiveActivities),
            Effect.catchCause((cause) =>
              Cause.hasInterrupts(cause)
                ? Effect.interrupt
                : Effect.logWarning("Failed to end idle Live Activities", { cause }),
            ),
          ),
        ],
        { concurrency: 4, discard: true },
      ).pipe(
        Effect.withSpan("relay.cron.prune_expired_state"),
        Observability.withSchemaErrorSpanAttributes,
        Effect.provide(layerRuntime),
      ),
    );

    const fetch = Layer.merge(
      Layer.mergeAll(
        HttpApiBuilder.layer(RelayApi, { openapiPath: "/openapi.json" }).pipe(
          Layer.provide(layerApp),
        ),
        HttpApiScalar.layer(RelayApi, { path: "/docs" }),
        RelayHttpApi.layerDocsRedirectRoute,
      ).pipe(
        Layer.provide([Etag.layerWeak, layerHttpPlatformNotSupported, RelayHttpApi.layerCors]),
      ),
      RelayHttpApi.layerNotFoundRoute,
    ).pipe(
      HttpRouter.toHttpEffect,
      Effect.provideService(HttpRouter.RouterConfig, RELAY_HTTP_ROUTER_CONFIG),
      withoutCapturedParentSpan,
      Effect.map((httpEffect) =>
        traceRelayHttpRequestWith(httpEffect, Layer.empty).pipe(
          Observability.withSchemaErrorSpanAttributes,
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
        Layer.provideMerge(Cloudflare.R2.ReadBucketBinding),
        Layer.provideMerge(Cloudflare.Email.SendBinding),
        Layer.provideMerge(HookInboxObject.layer),
        Layer.provideMerge(SandboxWakeObject.layer),
        Layer.provideMerge(layerSandboxWakeBinding),
        Layer.provideMerge(Cloudflare.Workers.FetchBinding),
        // Disable the duplicate runtime span; ours applies route/header/token redaction and rejects sender traceparent.
        Layer.provideMerge(
          Alchemy.Telemetry.layer(Layer.succeed(HttpMiddleware.TracerDisabledWhen)(() => true)),
        ),
        Layer.provideMerge(
          Layer.unwrap(
            Effect.gen(function* () {
              const { relay } = yield* RelayObservability;
              if (relay === undefined) return Layer.empty;
              const { traces, workerIngestToken } = relay;
              const targetToken = yield* Config.option(
                Config.Redacted("AXIOM_RELAY_WORKER_INGEST_TOKEN"),
              );
              if (Option.isNone(targetToken)) {
                return Axiom.Telemetry({
                  serviceName: "t3code-relay",
                  token: workerIngestToken,
                  traces,
                });
              }
              return Alchemy.Telemetry.layerOtlp({
                serviceName: "t3code-relay",
                traces: {
                  url: traces.otelTracesEndpoint,
                  headers: {
                    Authorization: Redacted.make(`Bearer ${Redacted.value(targetToken.value)}`),
                    "X-Axiom-Dataset": traces.name,
                  },
                },
              });
            }),
          ),
        ),
      ),
    ),
  ),
);

export default layer;
