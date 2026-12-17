// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/effect-fn-opportunity, effecttsgo/global-json-in-effect, effecttsgo/global-fetch-in-effect -- A Node development entry point with do-nothing stand-ins.
/**
 * Runs the relay API in Node against a local Postgres, for trying T3 Connect without Cloudflare.
 * Cloudflare-only pieces (push queues, email, rate limits, Cloudflare tunnels and DNS, telemetry)
 * are stand-ins that do nothing. See ./README.md.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttps from "node:https";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as PgClient from "@effect/sql-pg/PgClient";
import { RelayApi } from "@t3tools/contracts/relay";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import * as Config from "effect/Config";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Etag from "effect/http/Etag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as AccountDeletion from "../src/accounts/AccountDeletion.ts";
import * as AccountEmails from "../src/accounts/AccountEmails.ts";
import * as AgentActivityPublisher from "../src/agentActivity/AgentActivityPublisher.ts";
import * as AgentActivityRows from "../src/agentActivity/AgentActivityRows.ts";
import * as ApnsClient from "../src/agentActivity/ApnsClient.ts";
import * as ApnsDeliveries from "../src/agentActivity/ApnsDeliveries.ts";
import * as ApnsDeliveryQueue from "../src/agentActivity/ApnsDeliveryQueue.ts";
import * as ApnsProviderTokens from "../src/agentActivity/ApnsProviderTokens.ts";
import * as DeliveryAttempts from "../src/agentActivity/DeliveryAttempts.ts";
import * as Devices from "../src/agentActivity/Devices.ts";
import * as FcmAssertionSigner from "../src/agentActivity/FcmAssertionSigner.ts";
import * as FcmClient from "../src/agentActivity/FcmClient.ts";
import * as FcmDeliveries from "../src/agentActivity/FcmDeliveries.ts";
import * as FcmDeliveryQueueSender from "../src/agentActivity/FcmDeliveryQueueSender.ts";
import * as LiveActivities from "../src/agentActivity/LiveActivities.ts";
import * as MobileRegistrations from "../src/agentActivity/MobileRegistrations.ts";
import * as CloudMintSigner from "../src/auth/CloudMintSigner.ts";
import * as DpopProofs from "../src/auth/DpopProofs.ts";
import * as IdentityProvider from "../src/auth/IdentityProvider.ts";
import * as RelayTokens from "../src/auth/RelayTokens.ts";
import * as RelayConfiguration from "../src/Config.ts";
import * as RelayDb from "../src/db.ts";
import * as CloudflareApiPause from "../src/environments/CloudflareApiPause.ts";
import * as EnvironmentConnector from "../src/environments/EnvironmentConnector.ts";
import * as EnvironmentCredentials from "../src/environments/EnvironmentCredentials.ts";
import * as EnvironmentLinker from "../src/environments/EnvironmentLinker.ts";
import * as EnvironmentLinks from "../src/environments/EnvironmentLinks.ts";
import * as EnvironmentPublishSignatures from "../src/environments/EnvironmentPublishSignatures.ts";
import * as HostRequests from "../src/environments/HostRequests.ts";
import * as ManagedEndpointAllocations from "../src/environments/ManagedEndpointAllocations.ts";
import * as ManagedEndpointProvider from "../src/environments/ManagedEndpointProvider.ts";
import * as ManagedEndpointReaper from "../src/environments/ManagedEndpointReaper.ts";
import * as ManagedEndpointReleaseQueue from "../src/environments/ManagedEndpointReleaseQueue.ts";
import * as ManagedTunnelLimits from "../src/environments/ManagedTunnelLimits.ts";
import * as SpacetimeTunnels from "../src/environments/SpacetimeTunnels.ts";
import * as HeldHooks from "../src/hooks/HeldHooks.ts";
import * as HookForwarder from "../src/hooks/HookForwarder.ts";
import * as HookInbox from "../src/hooks/HookInbox.ts";
import * as RelayHttpApi from "../src/http/Api.ts";
import * as MobileTelemetry from "../src/mobileTelemetry/MobileTelemetry.ts";
import * as T3ChatAccounts from "../src/t3chat/T3ChatAccounts.ts";
import * as WebCrypto from "../src/WebCrypto.ts";

const stateDir = new URL("../../../.t3/relay-dev/", import.meta.url);
// Clerk keys and any overrides; the defaults below fit the setup in ./README.md.
if (NodeFS.existsSync(new URL("env", stateDir))) process.loadEnvFile(new URL("env", stateDir));
process.env.RELAY_DATABASE_URL ??= "postgres://relay@127.0.0.1:54329/relay";
process.env.RELAY_ORIGIN ??= "https://localhost:8787";

/** The cloud mint key pair, made once and kept, so linked hosts keep trusting this relay. */
const cloudMintKeys = () => {
  const file = new URL("cloud-mint.json", stateDir);
  if (NodeFS.existsSync(file)) {
    return JSON.parse(NodeFS.readFileSync(file, "utf8")) as {
      privateKey: string;
      publicKey: string;
    };
  }
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ed25519", {
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  NodeFS.writeFileSync(file, JSON.stringify({ privateKey, publicKey }), { mode: 0o600 });
  return { privateKey, publicKey };
};

const layerWebcrypto = Layer.mergeAll(
  Digest.layerWebCrypto,
  Mac.layerWebCrypto,
  Signature.layerWebCrypto,
).pipe(Layer.provideMerge(SecureRandom.layerWebCrypto));

const unavailable = (what: string) => Effect.die(`${what} is not available in the local relay`);

const layerDb = Layer.effect(
  RelayDb.RelayDb,
  Effect.gen(function* () {
    const db = yield* PgDrizzle.makeWithDefaults();
    return db as unknown as RelayDb.RelayDb["Service"];
  }),
).pipe(
  Layer.provide(
    Layer.unwrap(
      Effect.map(Config.Redacted("RELAY_DATABASE_URL"), (url) => PgClient.layer({ url })),
    ),
  ),
);

const layerSettings = Layer.effect(
  RelayConfiguration.RelayConfiguration,
  Effect.gen(function* () {
    const keys = cloudMintKeys();
    return RelayConfiguration.RelayConfiguration.of({
      relayIssuer: yield* Config.String("RELAY_ORIGIN"),
      apns: null,
      apnsDeliveryJobSigningSecret: Redacted.make(NodeCrypto.randomBytes(32).toString("base64")),
      clerkSecretKey: yield* Config.Redacted("CLERK_SECRET_KEY"),
      clerkPublishableKey: yield* Config.String("CLERK_PUBLISHABLE_KEY"),
      clerkJwtAudience: yield* Config.String("CLERK_JWT_AUDIENCE"),
      cloudMintPrivateKey: Redacted.make(keys.privateKey),
      cloudMintPublicKey: keys.publicKey,
      managedEndpointBaseDomain: undefined,
      managedEndpointNamespace: "local",
    });
  }),
);

// Cloudflare tunnels are not available locally; provisioning one fails at its first API call.
const layerNoCloudflareTunnels = ManagedEndpointProvider.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      ManagedEndpointProvider.layerTunnelClient({
        get: () => unavailable("Cloudflare Tunnel"),
        list: () => unavailable("Cloudflare Tunnel"),
        create: () => unavailable("Cloudflare Tunnel"),
        putConfiguration: () => unavailable("Cloudflare Tunnel"),
        getConfiguration: () => unavailable("Cloudflare Tunnel"),
        getToken: () => unavailable("Cloudflare Tunnel"),
        delete: () => unavailable("Cloudflare Tunnel"),
        disconnect: () => unavailable("Cloudflare Tunnel"),
      }),
      ManagedEndpointProvider.layerDnsClient({
        listRecords: () => unavailable("Cloudflare DNS"),
        createRecord: () => unavailable("Cloudflare DNS"),
        updateRecord: () => unavailable("Cloudflare DNS"),
        deleteRecord: () => unavailable("Cloudflare DNS"),
      }),
    ),
  ),
);

/** The relay's SpacetimeDB identity, made once per server and kept. */
const spacetimeToken = (server: string) =>
  Effect.promise(async () => {
    const file = new URL("spacetime-relay.json", stateDir);
    const saved = NodeFS.existsSync(file)
      ? (JSON.parse(NodeFS.readFileSync(file, "utf8")) as Record<string, string>)
      : {};
    const existing = saved[server];
    if (existing !== undefined) return existing;
    const response = await fetch(`${server}/v1/identity`, { method: "POST" });
    const { token } = (await response.json()) as { token: string };
    NodeFS.writeFileSync(file, JSON.stringify({ ...saved, [server]: token }), { mode: 0o600 });
    return token;
  });

const moduleBundle = Effect.promise(() =>
  NodeFS.promises
    .readFile(new URL("../../../packages/spacetime-tunnel/module/dist/bundle.js", import.meta.url))
    .then((bundle) => new Uint8Array(bundle)),
);

const layerSpacetimeTunnels = Layer.unwrap(
  Effect.gen(function* () {
    const server = yield* Config.String("SPACETIME_URL").pipe(
      Config.withDefault("http://127.0.0.1:3000"),
    );
    // Maincloud lets only a logged-in account create databases, so it needs that account's token.
    const token = yield* Config.Redacted("SPACETIME_TOKEN").pipe(Config.option);
    return SpacetimeTunnels.layer({
      server,
      token: Option.isSome(token) ? token.value : Redacted.make(yield* spacetimeToken(server)),
      namespace: yield* Config.String("SPACETIME_NAMESPACE").pipe(Config.withDefault("local")),
      moduleBundle: yield* Effect.cached(moduleBundle),
    });
  }),
).pipe(Layer.provideMerge(SpacetimeTunnels.layerHostRepliesInMemory));

const layerHookInbox = Layer.succeed(HookInbox.HookInbox, {
  hold: () => Effect.succeed(false),
  wake: () => Effect.succeed(false),
  clear: () => Effect.void,
});

const layerFoundation = Layer.empty.pipe(
  Layer.provideMerge(EnvironmentCredentials.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      CloudflareApiPause.layer,
      EnvironmentLinks.layer,
      ManagedEndpointAllocations.layer,
      ManagedTunnelLimits.layer,
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(LiveActivities.layer, T3ChatAccounts.layer)),
  Layer.provideMerge(DeliveryAttempts.layer),
  Layer.provideMerge(RelayTokens.layer.pipe(Layer.provideMerge(CloudMintSigner.layer))),
  Layer.provideMerge(RelayDb.RelayTransactions.layer.pipe(Layer.provideMerge(layerDb))),
  Layer.provideMerge(IdentityProvider.layerClerk),
  Layer.provideMerge(layerSettings),
  Layer.provideMerge(layerWebcrypto),
  Layer.provideMerge(FetchHttpClient.layer),
);

const layerRuntime = Layer.empty.pipe(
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
      ManagedEndpointReaper.layer.pipe(
        Layer.provide(
          Layer.succeed(ManagedEndpointReleaseQueue.ManagedEndpointReleaseQueueSender, {
            sendBatch: () => Effect.void,
          }),
        ),
      ),
      HeldHooks.layer,
      AccountDeletion.layer.pipe(
        Layer.provide(
          AccountEmails.layer({
            from: "noreply@localhost",
            send: (message) => Effect.logInfo("Local relay would send an email", { message }),
          }),
        ),
      ),
    ),
  ),
  Layer.provideMerge(layerNoCloudflareTunnels),
  Layer.provideMerge(DpopProofs.layer),
  Layer.provideMerge(ApnsDeliveries.layer),
  Layer.provideMerge(
    FcmDeliveries.layer.pipe(
      Layer.provide(
        Layer.succeed(FcmDeliveryQueueSender.FcmDeliveryQueueSender, {
          send: () => Effect.void,
        }),
      ),
      Layer.provideMerge(
        FcmClient.layer.pipe(
          Layer.provide(FcmAssertionSigner.layer),
          Layer.provide(Layer.succeed(WebCrypto.WebCrypto, { subtle: globalThis.crypto.subtle })),
        ),
      ),
    ),
  ),
  Layer.provideMerge(ApnsClient.layer.pipe(Layer.provideMerge(ApnsProviderTokens.layer))),
  Layer.provideMerge(
    ApnsDeliveryQueue.layer.pipe(
      Layer.provide(
        Layer.succeed(ApnsDeliveryQueue.ApnsDeliveryQueueSender, { send: () => Effect.void }),
      ),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(AgentActivityRows.layer, Devices.layer, layerHookInbox)),
  Layer.provideMerge(layerSpacetimeTunnels),
  Layer.provideMerge(layerFoundation),
);

// The Worker's cron, for the one job Spacetime tunnels add.
const layerSweep = Layer.effectDiscard(
  SpacetimeTunnels.current.pipe(
    Effect.flatMap((spacetime) => spacetime.sweep),
    Effect.tap((result) =>
      result.deleted > 0
        ? Effect.logInfo("Deleted expired Spacetime tunnels", result)
        : Effect.void,
    ),
    Effect.catch((error) => Effect.logWarning("Spacetime sweep failed", { error: error.message })),
    Effect.repeat(Schedule.spaced("5 minutes")),
    Effect.forkScoped,
  ),
).pipe(Layer.provide(layerRuntime));

const allowAll = () => Effect.succeed(true);

const layerMobileTelemetry = MobileTelemetry.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(MobileTelemetry.MobileTelemetrySettings, {
        axiomToken: Redacted.make("local"),
        destinations: {
          traces: { url: "https://localhost/unused", dataset: "local" },
          logs: { url: "https://localhost/unused", dataset: "local" },
          metrics: { url: "https://localhost/unused", dataset: "local" },
        },
      }),
      Layer.succeed(MobileTelemetry.MobileTelemetryRateLimiter, { allow: allowAll }),
      MobileTelemetry.layerSourceMaps.pipe(
        Layer.provide(
          Layer.succeed(MobileTelemetry.SourceMapObjects, { get: () => Effect.undefined }),
        ),
      ),
    ),
  ),
);

const layerApp = Layer.mergeAll(
  Layer.mergeAll(
    RelayHttpApi.layerHealthApi,
    RelayHttpApi.layerMetadataApi,
    RelayHttpApi.layerMobileApi,
    RelayHttpApi.layerClientApi,
    RelayHttpApi.layerTokenApi,
    RelayHttpApi.layerDpopClientApi,
    RelayHttpApi.layerServerApi,
    RelayHttpApi.layerHostEnrollmentApi,
  ).pipe(
    Layer.provide(HostRequests.layerAllowAllRateLimiter),
    Layer.provide(
      Layer.succeed(AgentActivityPublisher.AgentActivityPublishRateLimiter, { allow: allowAll }),
    ),
  ),
  HookForwarder.layerApi.pipe(
    Layer.provide(HookForwarder.layer),
    Layer.provide(
      Layer.succeed(HookForwarder.HookRateLimiter, {
        allowHook: allowAll,
        allowEndpoint: allowAll,
      }),
    ),
  ),
  MobileTelemetry.layerApi.pipe(Layer.provide(layerMobileTelemetry)),
  AccountDeletion.layerApi,
).pipe(
  Layer.provideMerge(RelayHttpApi.layerClientAuth),
  Layer.provideMerge(RelayHttpApi.layerDpopClientAuth),
  Layer.provideMerge(RelayHttpApi.layerEnvironmentAuth),
  Layer.provide(layerRuntime),
);

const layerServer = Effect.gen(function* () {
  const port = yield* Config.Port("RELAY_PORT").pipe(Config.withDefault(8787));
  const tls = new URL("tls/", stateDir);
  return HttpRouter.serve(
    Layer.mergeAll(
      HttpApiBuilder.layer(RelayApi, { openapiPath: "/openapi.json" }).pipe(
        Layer.provide(layerApp),
      ),
      RelayHttpApi.layerDocsRedirectRoute,
      SpacetimeTunnels.layerReplyRoute,
      RelayHttpApi.layerNotFoundRoute,
    ).pipe(Layer.provide([Etag.layerWeak, RelayHttpApi.layerCors])),
    { routerConfig: RelayHttpApi.RELAY_HTTP_ROUTER_CONFIG },
  ).pipe(
    // Route handlers ask for some services per request, so they come from the server's context.
    Layer.provide(layerRuntime),
    Layer.provide(
      NodeHttpServer.layer(
        () =>
          NodeHttps.createServer({
            cert: NodeFS.readFileSync(new URL("cert.pem", tls)),
            key: NodeFS.readFileSync(new URL("key.pem", tls)),
          }),
        { port, host: "127.0.0.1" },
      ),
    ),
  );
}).pipe(Layer.unwrap);

NodeRuntime.runMain(Layer.launch(Layer.merge(layerServer, layerSweep)));
