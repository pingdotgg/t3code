// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";
import { AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import { decodeRelayJwt, RELAY_MINT_REQUEST_TYP, signRelayJwt } from "@t3tools/shared/relayJwt";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpServer from "effect/http/HttpServer";
import * as NetAddress from "effect/net/NetAddress";
import * as NodePlatformCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";

import * as EnvironmentKeys from "./environmentKeys.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import * as CliTokenManager from "./CliTokenManager.ts";
import * as CloudLink from "./CloudLink.ts";
import * as ConnectReachability from "./ConnectReachability.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";
import * as TurnAttributionStore from "./TurnAttributionStore.ts";
import {
  AGENT_ACTIVITY_PENDING_REMOVALS_SECRET,
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_HOST_REQUEST_SECRET,
  CLOUD_LINKED_USER_ID,
  CLOUD_MINT_PUBLIC_KEY,
  HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "./config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";

const encode = (value: string) => new TextEncoder().encode(value);

const cloudMintKeys = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});

const layerTestServerEnvironment = Layer.succeed(
  ServerEnvironment.ServerEnvironment,
  ServerEnvironment.ServerEnvironment.of({
    getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-1")),
    getDescriptor: Effect.succeed({
      environmentId: EnvironmentId.make("environment-1"),
      label: "test-host",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    }),
  }),
);

const layerTestHttpServer = Layer.succeed(
  HttpServer.HttpServer,
  HttpServer.HttpServer.of({
    address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 3773),
    serve: () => Effect.void,
  }),
);

const makeEndpointRuntimeLayer = (appliedConfigs: Array<unknown>) =>
  Layer.succeed(
    ManagedEndpointRuntime.CloudManagedEndpointRuntime,
    ManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
      applyConfig: (config) =>
        Effect.sync(() => {
          appliedConfigs.push(config);
          return { status: "disabled" };
        }),
      inspectConnector: Effect.succeed(null),
      readinessChanged: Stream.never,
      recoveryRequests: Stream.never,
      requestRecovery: () => Effect.void,
      restartConnector: () => Effect.succeed(false),
      tunnelConnected: Stream.never,
      tunnelWanted: Stream.empty,
      withLinkStateLock: (effect) => effect,
    }),
  );

const makeBaseLayer = (policy?: ManagedPolicyDocument) => {
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-cloud-link-" }).pipe(
    Layer.provide(NodeServices.layer),
  );
  return Layer.mergeAll(
    NodeServices.layer,
    NodePlatformCrypto.layer,
    layerConfig,
    ServerSettings.ServerSettingsService.layerTest(),
    ManagedPolicy.layerTest(policy),
    SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer)),
    ServerEnvironment.layerIdentity.pipe(
      Layer.provide(layerConfig),
      Layer.provide(NodeServices.layer),
      Layer.provide(NodePlatformCrypto.layer),
    ),
  );
};

const LINKED_SECRETS = [
  [RELAY_URL_SECRET, "https://relay.test"],
  [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, "credential"],
  [HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET, "false"],
  [PUBLISH_AGENT_ACTIVITY_SECRET, "false"],
  [CLOUD_MINT_PUBLIC_KEY, cloudMintKeys.publicKey],
  [CLOUD_LINKED_USER_ID, "cloud-user-1"],
] as const;

const withService = <A, E>(
  options: {
    readonly policy?: ManagedPolicyDocument;
    /** The stored secrets before the service starts. Defaults to a linked environment. */
    readonly seed?: ReadonlyArray<readonly [name: string, value: string]>;
    readonly failWriteOf?: string;
    readonly relayFails?: boolean;
    readonly onHttpRequest?: (
      url: string,
      secrets: ServerSecretStore.ServerSecretStore["Service"],
    ) => Effect.Effect<Response, ServerSecretStore.SecretStoreError>;
  },
  body: (input: {
    readonly link: CloudLink.CloudLink["Service"];
    readonly auth: EnvironmentAuth.EnvironmentAuth["Service"];
    readonly attribution: TurnAttributionStore.TurnAttributionStore["Service"];
    readonly secrets: ServerSecretStore.ServerSecretStore["Service"];
    readonly listSecretNames: () => Effect.Effect<ReadonlyArray<string>>;
    readonly relayCalls: Array<boolean>;
    readonly awarenessLinkForgets: Array<true>;
    readonly appliedConfigs: Array<unknown>;
    readonly connectCredentialRequests: Array<
      Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["issueConnectCredential"]>[0]
    >;
  }) => Effect.Effect<A, E, never>,
) =>
  Effect.gen(function* () {
    const relayCalls: Array<boolean> = [];
    const awarenessLinkForgets: Array<true> = [];
    const appliedConfigs: Array<unknown> = [];
    const connectCredentialRequests: Array<
      Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["issueConnectCredential"]>[0]
    > = [];
    const layerBase = makeBaseLayer(options.policy);
    const layerRealSecrets = ServerSecretStore.layer.pipe(
      Layer.tap((context) => {
        const store = Context.get(context, ServerSecretStore.ServerSecretStore);
        return Effect.forEach(options.seed ?? LINKED_SECRETS, ([name, value]) =>
          store.set(name, encode(value)),
        );
      }),
      Layer.provide(layerBase),
    );
    const layerSecrets =
      options.failWriteOf === undefined
        ? layerRealSecrets
        : Layer.effect(
            ServerSecretStore.ServerSecretStore,
            Effect.gen(function* () {
              const real = yield* ServerSecretStore.ServerSecretStore;
              return ServerSecretStore.ServerSecretStore.of({
                ...real,
                set: (name, value) =>
                  name === options.failWriteOf
                    ? Effect.fail(
                        new ServerSecretStore.SecretStorePersistError({
                          resource: name,
                          cause: new Error("read-only"),
                        }),
                      )
                    : real.set(name, value),
              });
            }),
          ).pipe(Layer.provide(layerRealSecrets));
    const layerAuth = Layer.effect(
      EnvironmentAuth.EnvironmentAuth,
      Effect.gen(function* () {
        const real = yield* EnvironmentAuth.EnvironmentAuth;
        return EnvironmentAuth.EnvironmentAuth.of({
          ...real,
          issueConnectCredential: (input) =>
            Effect.sync(() => {
              connectCredentialRequests.push(input);
            }).pipe(Effect.andThen(real.issueConnectCredential(input))),
        });
      }),
    ).pipe(
      Layer.provide(
        EnvironmentAuth.layer.pipe(Layer.provide(layerSecrets), Layer.provide(layerBase)),
      ),
    );
    const layerHttpClient = options.onHttpRequest
      ? Layer.effect(
          HttpClient.HttpClient,
          Effect.gen(function* () {
            const secrets = yield* ServerSecretStore.ServerSecretStore;
            return HttpClient.make((request) =>
              options.onHttpRequest!(request.url, secrets).pipe(
                Effect.map((response) => HttpClientResponse.fromWeb(request, response)),
                Effect.orDie,
              ),
            );
          }),
        ).pipe(Layer.provide(layerSecrets))
      : Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            Effect.sync(() => {
              const bodyText =
                request.body._tag === "Uint8Array"
                  ? new TextDecoder().decode(request.body.body)
                  : "";
              const payload = JSON.parse(bodyText) as { holdWebhooksWhileOffline: boolean };
              relayCalls.push(payload.holdWebhooksWhileOffline);
              return HttpClientResponse.fromWeb(
                request,
                options.relayFails
                  ? new Response("unavailable", { status: 503 })
                  : Response.json(payload),
              );
            }),
          ),
        );
    const layerEndpointRuntime = makeEndpointRuntimeLayer(appliedConfigs);
    const layerDependencies = Layer.mergeAll(
      layerBase,
      layerSecrets,
      layerTestServerEnvironment,
      layerEndpointRuntime,
      ConnectReachability.layer.pipe(
        Layer.provide(
          Layer.mergeAll(layerEndpointRuntime, layerSecrets, layerHttpClient, layerBase),
        ),
      ),
      layerAuth,
      TurnAttributionStore.layer.pipe(Layer.provide(layerBase)),
      CliTokenManager.layer.pipe(
        Layer.provide(ExternalLauncher.layer),
        Layer.provide(Layer.mergeAll(layerSecrets, layerHttpClient, layerBase)),
      ),
      layerTestHttpServer,
      layerHttpClient,
    );
    return yield* Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const attribution = yield* TurnAttributionStore.TurnAttributionStore;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      const listSecretNames = () =>
        fs.readDirectory(config.secretsDir).pipe(
          Effect.map((entries) => entries.map((entry) => entry.replace(/\.bin$/, ""))),
          Effect.orElseSucceed(() => []),
        );
      return yield* body({
        link,
        auth,
        attribution,
        secrets,
        listSecretNames,
        relayCalls,
        awarenessLinkForgets,
        appliedConfigs,
        connectCredentialRequests,
      });
    }).pipe(
      Effect.provide(
        CloudLink.layerWithAwarenessCatchUp(
          undefined,
          Effect.sync(() => {
            awarenessLinkForgets.push(true);
          }),
        ).pipe(Layer.provideMerge(EnvironmentKeys.layer), Layer.provideMerge(layerDependencies)),
      ),
    );
  });

const readSecretText = (secrets: ServerSecretStore.ServerSecretStore["Service"], name: string) =>
  secrets
    .get(name)
    .pipe(
      Effect.map((value) => (Option.isSome(value) ? new TextDecoder().decode(value.value) : null)),
    );

it.effect("tells the relay before saving the hold setting locally", () =>
  withService({}, ({ link, secrets, relayCalls }) =>
    Effect.gen(function* () {
      yield* link.updatePreferences({ publishAgentActivity: true, holdWebhooksWhileOffline: true });
      assert.deepEqual(relayCalls, [true]);
      assert.equal(yield* readSecretText(secrets, HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET), "true");
    }),
  ),
);

it.effect("keeps both settings unchanged when the relay refuses the hold change", () =>
  withService({ relayFails: true }, ({ link, secrets }) =>
    Effect.gen(function* () {
      yield* link
        .updatePreferences({ publishAgentActivity: true, holdWebhooksWhileOffline: true })
        .pipe(Effect.flip);
      assert.equal(yield* readSecretText(secrets, PUBLISH_AGENT_ACTIVITY_SECRET), "false");
      assert.equal(yield* readSecretText(secrets, HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET), "false");
    }),
  ),
);

it.effect("mints a CabriCode Cloud credential under the host's device approval setting", () =>
  withService({}, ({ link, connectCredentialRequests, listSecretNames }) =>
    Effect.gen(function* () {
      const before = new Set(yield* listSecretNames());
      const proof = yield* signRelayJwt({
        privateKey: cloudMintKeys.privateKey,
        typ: RELAY_MINT_REQUEST_TYP,
        payload: {
          iss: "https://relay.test",
          aud: "t3-env:environment-1",
          sub: "cloud-user-1",
          // Longer than a file name can be, and not one: the marker is named by a digest.
          jti: "../mint-jti-1".padEnd(300, "x"),
          iat: 0,
          exp: 60,
          environmentId: "environment-1",
          clientProofKeyThumbprint: "client-jkt",
          cnf: { jkt: "client-jkt" },
          nonce: "mint-nonce-1",
          scope: ["environment:connect"],
        },
      }).pipe(Effect.provide(NodePlatformCrypto.layerSignature));
      yield* link.mintCredential({ proof });
      assert.deepEqual(connectCredentialRequests, [
        {
          proofKeyThumbprint: "client-jkt",
          requireApproval: false,
          subject: "cloud-connect",
          scopes: AuthStandardClientScopes,
        },
      ]);
      const markers = (yield* listSecretNames()).filter((name) => !before.has(name)).toSorted();
      assert.lengthOf(markers, 2);
      assert.match(markers[0]!, /^cloud-mint-jti-[0-9a-f]{64}$/);
      assert.match(markers[1]!, /^cloud-mint-nonce-[0-9a-f]{64}$/);
    }),
  ),
);

const signCloudProof = (typ: string, payload: Record<string, unknown>) =>
  signRelayJwt({
    privateKey: cloudMintKeys.privateKey,
    typ,
    payload: {
      iss: "https://relay.test",
      aud: "t3-env:environment-1",
      sub: "cloud-user-1",
      iat: 0,
      exp: 60,
      environmentId: "environment-1",
      ...payload,
    },
  }).pipe(Effect.provide(NodePlatformCrypto.layerSignature));

const signMint = (id: string, actor: Record<string, unknown>, jkt = "client-jkt") =>
  signCloudProof(RELAY_MINT_REQUEST_TYP, {
    jti: `mint-jti-${id}`,
    nonce: `mint-nonce-${id}`,
    clientProofKeyThumbprint: jkt,
    cnf: { jkt },
    scope: ["environment:connect"],
    ...actor,
  });

const signRevoke = (id: string, payload: Record<string, unknown> = {}, typ?: string) =>
  signCloudProof(typ ?? "cabricode-cloud-revoke+jwt", {
    jti: `revoke-jti-${id}`,
    nonce: `revoke-nonce-${id}`,
    scope: ["environment:revoke-actor"],
    ...payload,
  });

it.effect(
  "narrows a grantee's credential, signs who and what it is for, and keeps their name",
  () =>
    withService({}, ({ link, connectCredentialRequests, attribution }) =>
      Effect.gen(function* () {
        const grantee = { actorUserId: "cloud-user-2", grantAccessLevel: "connect" };
        const minted = yield* link.mintCredential({
          proof: yield* signMint("1", { ...grantee, actorDisplayName: "Mia" }),
        });
        assert.deepEqual(connectCredentialRequests, [
          {
            proofKeyThumbprint: "client-jkt",
            requireApproval: false,
            subject: "cabricode-actor:cloud-user-2",
            scopes: ["orchestration:read"],
          },
        ]);
        assert.deepInclude(yield* decodeRelayJwt(minted.proof), grantee);

        // An owner's response must not carry a level, and an older cloud expects neither field.
        const identified = yield* link.mintCredential({
          proof: yield* signMint("2", { actorUserId: "cloud-user-1" }),
        });
        const identifiedClaims = yield* decodeRelayJwt(identified.proof);
        assert.equal(identifiedClaims.actorUserId, "cloud-user-1");
        assert.notProperty(identifiedClaims, "grantAccessLevel");
        const older = yield* link.mintCredential({ proof: yield* signMint("3", {}) });
        assert.notProperty(yield* decodeRelayJwt(older.proof), "actorUserId");
        assert.deepEqual(
          connectCredentialRequests.slice(1).map((request) => request.subject),
          ["cloud-connect", "cloud-connect"],
        );

        const threadId = ThreadId.make("thread-1");
        yield* attribution.recordMessageAuthor({
          threadId,
          messageId: MessageId.make("message-1"),
          userId: "cloud-user-2",
          edited: false,
        });
        assert.equal(
          (yield* attribution.getThreadAuthors(threadId, null)).authorsByUserId["cloud-user-2"]
            ?.displayName,
          "Mia",
        );
      }),
    ),
);

it.effect("refuses to mint for claims that do not add up to an owner or a grantee", () =>
  withService({}, ({ link, connectCredentialRequests }) =>
    Effect.gen(function* () {
      const refused = [
        { actorUserId: "cloud-user-1", grantAccessLevel: "admin" },
        { actorUserId: "cloud-user-2" },
        { grantAccessLevel: "operate" },
        { actorUserId: "cloud-user-2", grantAccessLevel: "owner" },
      ];
      for (const [index, actor] of refused.entries()) {
        const error = yield* link
          .mintCredential({ proof: yield* signMint(String(index), actor) })
          .pipe(Effect.flip);
        assert.equal(error._tag, "CloudLinkProofRejectedError");
      }
      assert.deepEqual(connectCredentialRequests, []);
    }),
  ),
);

const connectAs = Effect.fnUntraced(function* (
  link: CloudLink.CloudLink["Service"],
  auth: EnvironmentAuth.EnvironmentAuth["Service"],
  id: string,
  actor: Record<string, unknown>,
) {
  const { credential } = yield* link.mintCredential({ proof: yield* signMint(id, actor, id) });
  yield* auth.exchangeBootstrapCredentialForAccessToken(
    credential,
    undefined,
    { deviceType: "desktop" },
    { proofKeyThumbprint: id },
  );
});

const activeSubjects = (auth: EnvironmentAuth.EnvironmentAuth["Service"]) =>
  auth
    .listSessions()
    .pipe(Effect.map((sessions) => sessions.map((session) => session.subject).toSorted()));

it.effect("ends exactly the access a signed revocation names, once", () =>
  withService({}, ({ link, auth, listSecretNames }) =>
    Effect.gen(function* () {
      yield* connectAs(link, auth, "owner-key", {});
      for (const user of ["2", "3", "4"]) {
        yield* connectAs(link, auth, `key-${user}`, {
          actorUserId: `cloud-user-${user}`,
          grantAccessLevel: "operate",
        });
      }
      const everyone = yield* activeSubjects(auth);
      assert.lengthOf(everyone, 4);

      const rejected = [
        yield* signRevoke("sub", { sub: "cloud-user-2" }),
        yield* signRevoke("env", { environmentId: "environment-2" }),
        yield* signRevoke("aud", { aud: "t3-env:environment-2" }),
        yield* signRevoke("iss", { iss: "https://other.test" }),
        yield* signRevoke("scope", { scope: ["environment:connect"] }),
        yield* signRevoke("long", { exp: 60 * 60 }),
        yield* signRevoke("typ", {}, RELAY_MINT_REQUEST_TYP),
        yield* signRelayJwt({
          privateKey: NodeCrypto.generateKeyPairSync("ed25519").privateKey.export({
            format: "pem",
            type: "pkcs8",
          }) as string,
          typ: "cabricode-cloud-revoke+jwt",
          payload: (yield* decodeRelayJwt(yield* signRevoke("key"))) as Record<string, unknown>,
        }).pipe(Effect.provide(NodePlatformCrypto.layerSignature)),
      ];
      for (const proof of rejected) {
        const error = yield* link.revokeActor({ proof }).pipe(Effect.flip);
        assert.equal(error._tag, "CloudLinkProofRejectedError");
      }
      assert.deepEqual(yield* activeSubjects(auth), everyone);

      const proof = yield* signRevoke("one", { actorUserId: "cloud-user-2" });
      assert.deepEqual(yield* link.revokeActor({ proof }), {
        ok: true,
        revokedSessions: 1,
        revokedLinks: 0,
      });
      assert.deepEqual(yield* activeSubjects(auth), [
        "cabricode-actor:cloud-user-3",
        "cabricode-actor:cloud-user-4",
        "cloud-connect",
      ]);
      assert.equal(
        (yield* link.revokeActor({ proof }).pipe(Effect.flip))._tag,
        "CloudLinkProofReplayedError",
      );
      const markers = (yield* listSecretNames()).filter((name) => name.startsWith("cloud-revoke-"));
      assert.lengthOf(markers, 2);

      const all = yield* link.revokeActor({ proof: yield* signRevoke("all") });
      assert.equal(all.revokedSessions, 2);
      assert.deepEqual(yield* activeSubjects(auth), ["cloud-connect"]);

      yield* link.revokeActor({
        proof: yield* signRevoke("owner", { actorUserId: "cloud-user-1" }),
      });
      assert.deepEqual(yield* activeSubjects(auth), []);
    }),
  ),
);

it.effect("ends all access the cloud gave, the owner's too, when the environment is unlinked", () =>
  withService({ onHttpRequest: () => Effect.die("unused") }, ({ link, auth }) =>
    Effect.gen(function* () {
      yield* connectAs(link, auth, "owner-key", {});
      yield* connectAs(link, auth, "key-2", {
        actorUserId: "cloud-user-2",
        grantAccessLevel: "admin",
      });
      assert.lengthOf(yield* activeSubjects(auth), 2);
      yield* link.unlink();
      assert.deepEqual(yield* activeSubjects(auth), []);
    }),
  ),
);

it.effect(
  "ends the old owner's access when someone else links a machine that was not unlinked",
  () =>
    withService({ onHttpRequest: () => Effect.die("unused") }, ({ link, auth, secrets }) =>
      Effect.gen(function* () {
        yield* connectAs(link, auth, "owner-key", {});
        const linkTo = (cloudUserId: string) =>
          link.applyRelayConfig({
            relayUrl: "https://relay.test",
            cloudUserId,
            environmentCredential: "t3env_new_credential",
            cloudMintPublicKey: cloudMintKeys.publicKey,
            endpointRuntime: null,
          });
        yield* linkTo("cloud-user-1");
        assert.deepEqual(yield* activeSubjects(auth), ["cloud-connect"]);
        // As `t3 connect` leaves it when it clears the link.
        yield* secrets.remove(CLOUD_LINKED_USER_ID);
        yield* linkTo("cloud-user-2");
        assert.deepEqual(yield* activeSubjects(auth), []);
      }),
    ),
);

it.effect("unlinks on startup and refuses to link when the policy turns Connect off", () =>
  withService(
    {
      policy: { schemaVersion: 1, organization: "Example Corp", limits: { connect: false } },
      seed: [
        [CLOUD_LINKED_USER_ID, "user-1"],
        [RELAY_URL_SECRET, "https://relay.test"],
      ],
      onHttpRequest: () => Effect.die("unused"),
    },
    ({ link, secrets, appliedConfigs }) =>
      Effect.gen(function* () {
        assert.isTrue(Option.isNone(yield* secrets.get(CLOUD_LINKED_USER_ID)));
        assert.deepEqual(appliedConfigs, [null]);

        const applyError = yield* link
          .applyRelayConfig({
            relayUrl: "https://relay.test",
            cloudUserId: "user-1",
            environmentCredential: "credential",
            cloudMintPublicKey: cloudMintKeys.publicKey,
            endpointRuntime: null,
          })
          .pipe(Effect.flip);
        const mintError = yield* link.mintCredential({ proof: "unused-proof" }).pipe(Effect.flip);
        assert.equal(applyError.message, "Example Corp's policy does not allow CabriCode Cloud.");
        assert.equal(mintError._tag, "ManagedPolicyRefusedError");
      }),
  ),
);

it.effect("clears and cancels pending host enrollment on unlink and skips stale host links", () => {
  const seenUrls: Array<string> = [];
  return withService(
    {
      onHttpRequest: (url, secrets) =>
        Effect.gen(function* () {
          seenUrls.push(url);
          if (url.endsWith("/link")) {
            // Simulate CLI `t3 connect unlink` removing the request while `/link` is in flight.
            yield* secrets.remove(CLOUD_HOST_REQUEST_SECRET);
            return Response.json({
              ok: true,
              environmentId: "environment-1",
              cloudUserId: "cloud-user-2",
              endpoint: {
                httpBaseUrl: "http://127.0.0.1:3773",
                wsBaseUrl: "ws://127.0.0.1:3773",
                providerKind: "manual",
              },
              endpointRuntime: null,
              relayIssuer: "https://relay.test",
              environmentCredential: "t3env_new_credential",
              cloudMintPublicKey: cloudMintKeys.publicKey,
            });
          }
          return Response.json({
            requestId: "hr_pending_1",
            status: "cancelled",
            expiresAt: "2026-12-12T00:00:00.000Z",
            challenge: null,
          });
        }),
    },
    ({ link, secrets, awarenessLinkForgets }) =>
      Effect.gen(function* () {
        const makeRecord = (requestId: string) =>
          encode(
            JSON.stringify({
              requestId,
              relayUrl: "https://relay.test",
              hostKeyThumbprint: "thumbprint",
              maskedAddress: "t***@example.com",
              status: "approved",
              expiresAt: "2026-12-12T00:00:00.000Z",
              lastError: null,
            }),
          );
        yield* secrets.set(CLOUD_HOST_REQUEST_SECRET, makeRecord("hr_pending_1"));
        yield* secrets.set(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET, encode('["thread-stale"]'));
        yield* link.unlink();
        assert.isTrue(Option.isNone(yield* secrets.get(CLOUD_HOST_REQUEST_SECRET)));
        assert.isTrue(Option.isNone(yield* secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET)));
        assert.equal(awarenessLinkForgets.length, 1);
        assert.deepEqual(seenUrls, ["https://relay.test/v1/host-requests/hr_pending_1/cancel"]);

        // An in-flight host enrollment step that lost the race to unlink must not contact the relay.
        assert.isFalse(
          yield* link.linkFromHostRequest("http://127.0.0.1:3773", {
            relayUrl: "https://relay.test",
            requestId: "hr_pending_1",
            challenge: "stale-challenge",
          }),
        );
        assert.deepEqual(seenUrls, ["https://relay.test/v1/host-requests/hr_pending_1/cancel"]);

        // If unlink removes the request while `/link` is in flight, local credentials must not be installed.
        yield* secrets.set(CLOUD_HOST_REQUEST_SECRET, makeRecord("hr_pending_2"));
        assert.isFalse(
          yield* link.linkFromHostRequest("http://127.0.0.1:3773", {
            relayUrl: "https://relay.test",
            requestId: "hr_pending_2",
            challenge: "in-flight-challenge",
          }),
        );
        assert.deepEqual(seenUrls, [
          "https://relay.test/v1/host-requests/hr_pending_1/cancel",
          "https://relay.test/v1/host-requests/hr_pending_2/link",
        ]);
        assert.isTrue(Option.isNone(yield* secrets.get(CLOUD_LINKED_USER_ID)));
        assert.isTrue(Option.isNone(yield* secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET)));
      }),
  );
});

it.effect("keeps a new link retryable when the tunnel config cannot be saved", () =>
  withService({ seed: [], failWriteOf: CLOUD_ENDPOINT_RUNTIME_CONFIG }, ({ link, secrets }) =>
    Effect.gen(function* () {
      const error = yield* link
        .applyRelayConfig({
          relayUrl: "https://relay.test",
          cloudUserId: "cloud-user-2",
          environmentCredential: "t3env_new_credential",
          cloudMintPublicKey: cloudMintKeys.publicKey,
          endpointRuntime: { providerKind: "cloudflare_tunnel", connectorToken: "test-token" },
        })
        .pipe(Effect.flip);
      assert.strictEqual(error._tag, "CloudLinkInternalError");
      assert.isTrue(Option.isSome(yield* secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET)));
      assert.isTrue(Option.isNone(yield* secrets.get(CLOUD_LINKED_USER_ID)));
    }),
  ),
);
