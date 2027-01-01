// First, so that a run inside T3 Code does not take this host for the one around it.
import "../../../apps/server/src/testUtils/managedServiceEnv.setup.ts";
import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";

import * as EnvironmentAuth from "../../../apps/server/src/auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../../../apps/server/src/auth/ServerSecretStore.ts";
import * as CliTokenManager from "../../../apps/server/src/cloud/CliTokenManager.ts";
import * as CloudLink from "../../../apps/server/src/cloud/CloudLink.ts";
import * as HostConfig from "../../../apps/server/src/cloud/config.ts";
import * as ConnectReachability from "../../../apps/server/src/cloud/ConnectReachability.ts";
import * as EnvironmentKeys from "../../../apps/server/src/cloud/environmentKeys.ts";
import * as ManagedEndpointRuntime from "../../../apps/server/src/cloud/ManagedEndpointRuntime.ts";
import * as ServerConfig from "../../../apps/server/src/config.ts";
import * as ServerEnvironment from "../../../apps/server/src/environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../../apps/server/src/persistence/Sqlite.ts";
import * as ManagedPolicy from "../../../apps/server/src/policy/ManagedPolicy.ts";
import * as ExternalLauncher from "../../../apps/server/src/process/externalLauncher.ts";
import * as ServerSettings from "../../../apps/server/src/serverSettings.ts";
import * as CloudMintSigner from "../src/auth/CloudMintSigner.ts";
import * as DpopProofs from "../src/auth/DpopProofs.ts";
import * as RelayConfiguration from "../src/Config.ts";
import * as EnvironmentConnector from "../src/environments/EnvironmentConnector.ts";
import * as EnvironmentLinks from "../src/environments/EnvironmentLinks.ts";
import * as RelaySchema from "../src/persistence/schema.ts";
import * as RelayRuntime from "../src/runtime.ts";
import * as PGliteRelayDb from "../testkit/PGliteRelayDb.ts";
import * as Crypto from "../testkit/story/Crypto.ts";

const USER_ID = "cloud-user-1";
const HOSTNAME = "box.tunnels.test";
const mintKeys = Crypto.getTestKeys();
const decodeMintRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ proof: Schema.String })),
);

/** A host as `t3` runs it, linked to this relay. Only its tunnel and its network are missing. */
const makeHostLayer = () => {
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-relay-host-" }).pipe(
    Layer.provide(NodeServices.layer),
  );
  const layerBase = Layer.mergeAll(
    NodeServices.layer,
    RelayRuntime.layerWebcrypto,
    layerConfig,
    ServerSettings.ServerSettingsService.layerTest(),
    ManagedPolicy.layerTest(),
    SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer)),
    ServerEnvironment.layerIdentity.pipe(
      Layer.provide(Layer.mergeAll(layerConfig, NodeServices.layer, RelayRuntime.layerWebcrypto)),
    ),
  );
  const layerSecrets = ServerSecretStore.layer.pipe(
    Layer.tap((context) =>
      Effect.forEach(
        [
          [HostConfig.RELAY_URL_SECRET, Crypto.TEST_RELAY_ISSUER],
          [HostConfig.CLOUD_MINT_PUBLIC_KEY, mintKeys.cloudMintPublicKey],
          [HostConfig.CLOUD_LINKED_USER_ID, USER_ID],
        ] as const,
        ([name, value]) =>
          Context.get(context, ServerSecretStore.ServerSecretStore).set(
            name,
            new TextEncoder().encode(value),
          ),
      ),
    ),
    Layer.provide(layerBase),
  );
  const layerTunnel = Layer.succeed(ManagedEndpointRuntime.CloudManagedEndpointRuntime, {
    applyConfig: () => Effect.succeed({ status: "disabled" }),
    inspectConnector: Effect.succeed(null),
    readinessChanged: Stream.never,
    recoveryRequests: Stream.never,
    requestRecovery: () => Effect.void,
    restartConnector: () => Effect.succeed(false),
    tunnelConnected: Stream.never,
    tunnelWanted: Stream.empty,
    withLinkStateLock: (effect) => effect,
  });
  const layerNetwork = Layer.mergeAll(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("A mint asks nobody")),
    ),
    Layer.succeed(
      HttpServer.HttpServer,
      HttpServer.HttpServer.of({
        address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
        serve: () => Effect.void,
      }),
    ),
  );
  const layerPlatform = Layer.mergeAll(layerBase, layerSecrets, layerTunnel, layerNetwork);
  return CloudLink.layerWithAwarenessCatchUp(undefined, Effect.void).pipe(
    Layer.provideMerge(EnvironmentKeys.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        EnvironmentAuth.layer,
        ConnectReachability.layer,
        CliTokenManager.layer.pipe(Layer.provide(ExternalLauncher.layer)),
      ),
    ),
    Layer.provideMerge(ServerEnvironment.layer),
    Layer.provideMerge(layerPlatform),
  );
};

// The relay refuses a host whose signed descriptor does not compare equal to the one it sent, which
// would cut that host off from T3 Connect. Both sides are the real ones here.
it.effect("the relay accepts the credential and the descriptor that a real host mints", () =>
  Effect.gen(function* () {
    const host = yield* CloudLink.CloudLink;
    const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
    const { publicKey } = yield* EnvironmentKeys.EnvironmentSigningKey;
    const relayDb = yield* PGliteRelayDb.makePgliteRelayDb;
    const at = "1970-01-01T00:00:00.000Z";
    const row = { userId: USER_ID, environmentId, createdAt: at, updatedAt: at };
    yield* Effect.promise(() =>
      relayDb.db.insert(RelaySchema.relayEnvironmentLinks).values({
        ...row,
        environmentPublicKey: publicKey,
        endpointHttpBaseUrl: `https://${HOSTNAME}/`,
        endpointWsBaseUrl: `wss://${HOSTNAME}/ws`,
        endpointProviderKind: "cloudflare_tunnel",
      }),
    );
    yield* Effect.promise(() =>
      relayDb.db.insert(RelaySchema.relayManagedEndpointAllocations).values({
        ...row,
        hostname: HOSTNAME,
        tunnelId: "tunnel-1",
        tunnelName: "box",
        dnsRecordId: "dns-1",
        readyAt: at,
      }),
    );
    const layerRelay = EnvironmentConnector.layer.pipe(
      Layer.provide(Layer.merge(EnvironmentLinks.layer, DpopProofs.layer)),
      Layer.provide(relayDb.layer),
      Layer.provide(CloudMintSigner.layer),
      Layer.provide(
        RelayConfiguration.layer({
          relayIssuer: Crypto.TEST_RELAY_ISSUER,
          apns: null,
          clerkSecretKey: Redacted.make("unused"),
          clerkPublishableKey: "unused",
          clerkJwtAudience: "unused",
          apnsDeliveryJobSigningSecret: Redacted.make("unused"),
          cloudMintPrivateKey: Redacted.make(mintKeys.cloudMintPrivateKey),
          cloudMintPublicKey: mintKeys.cloudMintPublicKey,
          managedEndpointBaseDomain: "tunnels.test",
          managedEndpointNamespace: undefined,
          managedEndpointConnectorTokenKey: Redacted.make("unused"),
        }),
      ),
      Layer.provide(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) => {
            const body = request.body._tag === "Uint8Array" ? request.body.body : undefined;
            return host.mintCredential(decodeMintRequest(new TextDecoder().decode(body))).pipe(
              Effect.map((minted) => HttpClientResponse.fromWeb(request, Response.json(minted))),
              Effect.orDie,
            );
          }),
        ),
      ),
      Layer.provide(RelayRuntime.layerWebcrypto),
    );
    const connected = yield* EnvironmentConnector.EnvironmentConnector.use((relay) =>
      relay.connect({
        userId: USER_ID,
        environmentId,
        clientProof: {
          thumbprint: "client-jkt",
          jti: "proof-1",
          iat: 0,
          expiresAt: DateTime.makeUnsafe(60_000),
        },
      }),
    ).pipe(Effect.provide(layerRelay));
    expect(connected.credential).toBeTruthy();
    expect(connected.descriptor).toMatchObject({
      environmentId,
      capabilities: { connectCredentialSocket: true },
    });
  }).pipe(Effect.provide(makeHostLayer()), Effect.scoped),
);
