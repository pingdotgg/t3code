// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";
import {
  AuthSessionId,
  AuthStandardClientScopes,
  AuthViewOnlyClientScopes,
  EnvironmentId,
} from "@t3tools/contracts";
import { RELAY_MINT_REQUEST_TYP, signRelayJwt } from "@t3tools/shared/relayJwt";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientResponse, HttpServer } from "effect/http";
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
import {
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_HOST_REQUEST_SECRET,
  CLOUD_LINKED_USER_ID,
  CLOUD_MINT_PUBLIC_KEY,
  CLOUD_SHARING_MODE,
  CLOUD_SHARING_MODE_CHANGE_PENDING,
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
const callerSession = AuthSessionId.make("session-phone");
let mintProofCount = 0;
const mintRequest = Effect.gen(function* () {
  mintProofCount += 1;
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
  const proof = yield* signRelayJwt({
    privateKey: cloudMintKeys.privateKey,
    typ: RELAY_MINT_REQUEST_TYP,
    payload: {
      iss: "https://relay.test",
      aud: "t3-env:environment-1",
      sub: "cloud-user-1",
      jti: `jti-${mintProofCount}`,
      iat: now,
      exp: now + 60,
      environmentId: "environment-1",
      clientProofKeyThumbprint: "thumbprint",
      cnf: { jkt: "thumbprint" },
      nonce: `nonce-${mintProofCount}`,
      scope: ["environment:connect"],
    },
  });
  return { proof };
}).pipe(Effect.orDie, Effect.provide(NodePlatformCrypto.layerSignature));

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

const makeEndpointRuntimeLayer = (
  applyConfig: ManagedEndpointRuntime.CloudManagedEndpointRuntime["Service"]["applyConfig"] = () =>
    Effect.succeed({ status: "disabled" }),
) =>
  Layer.succeed(
    ManagedEndpointRuntime.CloudManagedEndpointRuntime,
    ManagedEndpointRuntime.CloudManagedEndpointRuntime.of({
      applyConfig,
      inspectConnector: Effect.succeed(null),
      readinessChanged: Stream.never,
      recoveryRequests: Stream.never,
      requestRecovery: () => Effect.void,
      restartConnector: () => Effect.succeed(false),
      tunnelConnected: Stream.never,
      withLinkStateLock: (effect) => effect,
    }),
  );

const makeBaseLayer = (prefix: string, managedPolicy = ManagedPolicy.layerTest()) => {
  const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix }).pipe(
    Layer.provide(NodeServices.layer),
  );
  return Layer.mergeAll(
    NodeServices.layer,
    NodePlatformCrypto.layer,
    layerConfig,
    ServerSettings.ServerSettingsService.layerTest(),
    managedPolicy,
    SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer)),
    ServerEnvironment.layerIdentity.pipe(
      Layer.provide(layerConfig),
      Layer.provide(NodeServices.layer),
      Layer.provide(NodePlatformCrypto.layer),
    ),
  );
};

const withService = <A, E>(
  options: {
    readonly failWriteOf?: string;
    readonly failSecretRead?: string;
    readonly relayFails?: boolean;
    readonly auth?: Partial<EnvironmentAuth.EnvironmentAuth["Service"]>;
    readonly initialSecrets?: ReadonlyArray<readonly [string, string]>;
    readonly onHttpRequest?: (
      url: string,
      secrets: ServerSecretStore.ServerSecretStore["Service"],
    ) => Effect.Effect<Response, ServerSecretStore.SecretStoreError>;
  },
  body: (input: {
    readonly preferences: { readonly update: CloudLink.CloudLink["Service"]["updatePreferences"] };
    readonly mintCredential: CloudLink.CloudLink["Service"]["mintCredential"];
    readonly link: CloudLink.CloudLink["Service"];
    readonly unlink: CloudLink.CloudLink["Service"]["unlink"];
    readonly applyRelayConfig: CloudLink.CloudLink["Service"]["applyRelayConfig"];
    readonly linkFromHostRequest: CloudLink.CloudLink["Service"]["linkFromHostRequest"];
    readonly secrets: ServerSecretStore.ServerSecretStore["Service"];
    readonly listSecretNames: () => Effect.Effect<ReadonlyArray<string>>;
    readonly relayCalls: Array<boolean>;
    readonly connectCredentialRequests: Array<
      Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["issueConnectCredential"]>[0]
    >;
  }) => Effect.Effect<A, E, never>,
) =>
  Effect.gen(function* () {
    const relayCalls: Array<boolean> = [];
    const connectCredentialRequests: Array<
      Parameters<EnvironmentAuth.EnvironmentAuth["Service"]["issueConnectCredential"]>[0]
    > = [];
    const layerBase = makeBaseLayer("t3-cloud-link-");
    const layerRealSecrets = ServerSecretStore.layer.pipe(
      Layer.tap((context) => {
        const store = Context.get(context, ServerSecretStore.ServerSecretStore);
        const initial: ReadonlyArray<readonly [string, Uint8Array]> = [
          [RELAY_URL_SECRET, encode("https://relay.test")],
          [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("credential")],
          [HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET, encode("false")],
          [PUBLISH_AGENT_ACTIVITY_SECRET, encode("false")],
          [CLOUD_MINT_PUBLIC_KEY, encode(cloudMintKeys.publicKey)],
          [CLOUD_LINKED_USER_ID, encode("cloud-user-1")],
          ...(options.initialSecrets ?? []).map(([name, value]) => [name, encode(value)] as const),
        ];
        return Effect.forEach(initial, ([name, value]) => store.set(name, value));
      }),
      Layer.provide(layerBase),
    );
    const layerSecrets =
      options.failWriteOf === undefined && options.failSecretRead === undefined
        ? layerRealSecrets
        : Layer.effect(
            ServerSecretStore.ServerSecretStore,
            Effect.gen(function* () {
              const real = yield* ServerSecretStore.ServerSecretStore;
              return ServerSecretStore.ServerSecretStore.of({
                ...real,
                get: (name) =>
                  name === options.failSecretRead
                    ? Effect.fail(
                        new ServerSecretStore.SecretStoreReadError({
                          resource: name,
                          cause: new Error("busy"),
                        }),
                      )
                    : real.get(name),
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
          // The tests' caller is a fixed session id the store never issued.
          isSessionActive: () => Effect.succeed(true),
          issueConnectCredential: (input) =>
            Effect.sync(() => {
              connectCredentialRequests.push(input);
            }).pipe(Effect.andThen(real.issueConnectCredential(input))),
          ...options.auth,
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
    const layerEndpointRuntime = makeEndpointRuntimeLayer();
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
      CliTokenManager.layer.pipe(
        Layer.provide(ExternalLauncher.layer),
        Layer.provide(Layer.mergeAll(layerSecrets, layerHttpClient, layerBase)),
      ),
      layerTestHttpServer,
      layerHttpClient,
    );
    return yield* Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const fs = yield* FileSystem.FileSystem;
      const config = yield* ServerConfig.ServerConfig;
      const listSecretNames = () =>
        fs.readDirectory(config.secretsDir).pipe(
          Effect.map((entries) => entries.map((entry) => entry.replace(/\.bin$/, ""))),
          Effect.orElseSucceed(() => []),
        );
      return yield* body({
        preferences: { update: link.updatePreferences },
        mintCredential: link.mintCredential,
        link,
        unlink: link.unlink,
        applyRelayConfig: link.applyRelayConfig,
        linkFromHostRequest: link.linkFromHostRequest,
        secrets,
        listSecretNames,
        relayCalls,
        connectCredentialRequests,
      });
    }).pipe(
      Effect.provide(
        CloudLink.layerWithAwarenessCatchUp().pipe(
          Layer.provideMerge(EnvironmentKeys.layer),
          Layer.provideMerge(layerDependencies),
        ),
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
  withService({}, ({ preferences, secrets, relayCalls }) =>
    Effect.gen(function* () {
      yield* preferences.update({ publishAgentActivity: true, holdWebhooksWhileOffline: true });
      assert.deepEqual(relayCalls, [true]);
      assert.equal(yield* readSecretText(secrets, HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET), "true");
    }),
  ),
);

it.effect("keeps both settings unchanged when the relay refuses the hold change", () =>
  withService({ relayFails: true }, ({ preferences, secrets }) =>
    Effect.gen(function* () {
      yield* preferences
        .update({ publishAgentActivity: true, holdWebhooksWhileOffline: true })
        .pipe(Effect.flip);
      assert.equal(yield* readSecretText(secrets, PUBLISH_AGENT_ACTIVITY_SECRET), "false");
      assert.equal(yield* readSecretText(secrets, HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET), "false");
    }),
  ),
);

it.effect("mints a T3 Connect credential under the host's device approval setting", () =>
  withService({}, ({ mintCredential, connectCredentialRequests, listSecretNames }) =>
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
      yield* mintCredential({ proof });
      assert.deepEqual(connectCredentialRequests, [
        {
          proofKeyThumbprint: "client-jkt",
          requireApproval: false,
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

it.effect.each([
  { name: "no stored mode", initial: [], scopes: AuthStandardClientScopes },
  {
    name: "Full control",
    initial: [[CLOUD_SHARING_MODE, "full-control"]] as const,
    scopes: AuthStandardClientScopes,
  },
  {
    name: "View only",
    initial: [[CLOUD_SHARING_MODE, "view-only"]] as const,
    scopes: AuthViewOnlyClientScopes,
  },
  {
    name: "a mode this version doesn't know",
    initial: [[CLOUD_SHARING_MODE, "guest"]] as const,
    scopes: AuthViewOnlyClientScopes,
  },
])("a device minting under $name gets the matching scopes", ({ initial, scopes }) =>
  withService({ initialSecrets: initial }, ({ link, connectCredentialRequests }) =>
    Effect.gen(function* () {
      yield* link.mintCredential(yield* mintRequest);
      assert.deepEqual(connectCredentialRequests, [
        { proofKeyThumbprint: "thumbprint", requireApproval: false, scopes },
      ]);
    }),
  ),
);

it.effect("an unreadable mode refuses the mint instead of granting full access", () =>
  withService({ failSecretRead: CLOUD_SHARING_MODE }, ({ link, connectCredentialRequests }) =>
    Effect.gen(function* () {
      const failure = yield* link.mintCredential(yield* mintRequest).pipe(Effect.flip);
      assert.equal(failure._tag, "CloudLinkInternalError");
      assert.deepEqual(connectCredentialRequests, []);
    }),
  ),
);

it.effect("a mode change stores the mode before signing anyone out", () => {
  const seenAtRevoke: Array<string | null> = [];
  let store: ServerSecretStore.ServerSecretStore["Service"] | undefined;
  return withService(
    {
      auth: {
        revokeOtherAccess: (sessionId) =>
          readSecretText(store!, CLOUD_SHARING_MODE).pipe(
            Effect.orDie,
            Effect.map((mode) => void seenAtRevoke.push(sessionId, mode)),
          ),
      },
    },
    ({ link, secrets }) =>
      Effect.gen(function* () {
        store = secrets;
        const state = yield* link.setSharingMode("view-only", callerSession);
        assert.deepEqual(seenAtRevoke, [callerSession, "view-only"]);
        assert.equal(state.sharingMode, "view-only");
        assert.equal(state.sharingModeChangePending, false);
        assert.isNull(yield* readSecretText(secrets, CLOUD_SHARING_MODE_CHANGE_PENDING));
      }),
  );
});

it.effect("a caller signed out while its change waited can't undo the mode", () => {
  const revoked: Array<string> = [];
  return withService(
    {
      initialSecrets: [[CLOUD_SHARING_MODE, "view-only"]],
      auth: {
        isSessionActive: () => Effect.succeed(false),
        revokeOtherAccess: (sessionId) => Effect.sync(() => void revoked.push(sessionId)),
      },
    },
    ({ link, secrets }) =>
      Effect.gen(function* () {
        const failure = yield* link.setSharingMode("full-control", callerSession).pipe(Effect.flip);
        assert.equal(failure._tag, "CloudLinkInternalError");
        assert.equal(yield* readSecretText(secrets, CLOUD_SHARING_MODE), "view-only");
        assert.deepEqual(revoked, []);
      }),
  );
});

it.effect("a failed sign-out keeps the new mode and says the change isn't finished", () => {
  let failing = true;
  return withService(
    {
      auth: {
        revokeOtherAccess: () =>
          failing
            ? Effect.fail(
                new EnvironmentAuth.ServerAuthOtherSessionsRevocationError({
                  cause: new Error("locked"),
                }),
              )
            : Effect.void,
      },
    },
    ({ link, secrets }) =>
      Effect.gen(function* () {
        const failure = yield* link.setSharingMode("view-only", callerSession).pipe(Effect.flip);
        assert.equal(failure._tag, "CloudLinkInternalError");
        assert.equal(yield* readSecretText(secrets, CLOUD_SHARING_MODE), "view-only");
        const pending = yield* link.linkState();
        assert.equal(pending.sharingMode, "view-only");
        assert.equal(pending.sharingModeChangePending, true);

        failing = false;
        const retried = yield* link.setSharingMode("view-only", callerSession);
        assert.equal(retried.sharingModeChangePending, false);
      }),
  );
});

it.effect("a change the client walks away from still signs the others out", () => {
  let release!: () => void;
  let started!: () => void;
  let revoked = false;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const atRevoke = new Promise<void>((resolve) => {
    started = resolve;
  });
  return withService(
    {
      auth: {
        revokeOtherAccess: () =>
          Effect.promise(() => {
            started();
            return released;
          }).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                revoked = true;
              }),
            ),
          ),
      },
    },
    ({ link, secrets }) =>
      Effect.gen(function* () {
        const change = yield* link
          .setSharingMode("view-only", callerSession)
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => atRevoke);
        const interrupted = yield* Fiber.interrupt(change).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        release();
        yield* Fiber.join(interrupted);
        assert.isTrue(revoked);
        assert.isNull(yield* readSecretText(secrets, CLOUD_SHARING_MODE_CHANGE_PENDING));
      }),
  );
});

it.effect("a mint in progress finishes before a mode change can sign anyone out", () => {
  const events: Array<string> = [];
  let release!: () => void;
  let started!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const atMint = new Promise<void>((resolve) => {
    started = resolve;
  });
  return withService(
    {
      auth: {
        issueConnectCredential: (input) =>
          Effect.promise(() => {
            started();
            return released;
          }).pipe(
            Effect.map(() => {
              events.push(`minted:${String(input.scopes?.length)}`);
              return { credential: "credential", expiresAt: DateTime.makeUnsafe(120_000) };
            }),
          ),
        revokeOtherAccess: () => Effect.sync(() => void events.push("revoked")),
      },
    },
    ({ link }) =>
      Effect.gen(function* () {
        const mint = yield* link.mintCredential(yield* mintRequest).pipe(Effect.forkChild);
        yield* Effect.promise(() => atMint);
        const change = yield* link
          .setSharingMode("view-only", callerSession)
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        assert.deepEqual(events, []);
        release();
        yield* Fiber.join(mint);
        yield* Fiber.join(change);
        assert.deepEqual(events, [`minted:${AuthStandardClientScopes.length}`, "revoked"]);
      }),
  );
});

it.effect("a mint during a mode change waits and gets the new scopes", () => {
  let release!: () => void;
  let started!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const atRevoke = new Promise<void>((resolve) => {
    started = resolve;
  });
  return withService(
    {
      auth: {
        revokeOtherAccess: () =>
          Effect.promise(() => {
            started();
            return released;
          }),
      },
    },
    ({ link, connectCredentialRequests }) =>
      Effect.gen(function* () {
        const request = yield* mintRequest;
        const change = yield* link
          .setSharingMode("view-only", callerSession)
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => atRevoke);
        const mint = yield* link.mintCredential(request).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        assert.deepEqual(connectCredentialRequests, []);
        release();
        yield* Fiber.join(change);
        yield* Fiber.join(mint);
        assert.deepEqual(
          connectCredentialRequests.map((request) => request.scopes),
          [AuthViewOnlyClientScopes],
        );
      }),
  );
});

it.effect("unlinks on startup and refuses to link when the policy turns Connect off", () =>
  Effect.gen(function* () {
    const appliedConfigs: Array<unknown> = [];
    const layerBase = makeBaseLayer(
      "t3-cloud-link-policy-",
      ManagedPolicy.layerTest({
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { connect: false },
      }),
    );
    const layerSecrets = ServerSecretStore.layer.pipe(
      Layer.tap((context) => {
        const store = Context.get(context, ServerSecretStore.ServerSecretStore);
        return Effect.all([
          store.set(CLOUD_LINKED_USER_ID, encode("user-1")),
          store.set(RELAY_URL_SECRET, encode("https://relay.test")),
        ]);
      }),
      Layer.provide(layerBase),
    );
    const layerEndpointRuntime = makeEndpointRuntimeLayer((config) =>
      Effect.sync(() => {
        appliedConfigs.push(config);
        return { status: "disabled" as const };
      }),
    );
    const layerHttpClient = Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("unused")),
    );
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
      EnvironmentAuth.layer.pipe(Layer.provide(layerSecrets), Layer.provide(layerBase)),
      CliTokenManager.layer.pipe(
        Layer.provide(ExternalLauncher.layer),
        Layer.provide(Layer.mergeAll(layerSecrets, layerHttpClient, layerBase)),
      ),
      layerTestHttpServer,
      layerHttpClient,
    );
    yield* Effect.gen(function* () {
      const link = yield* CloudLink.CloudLink;
      const secrets = yield* ServerSecretStore.ServerSecretStore;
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
      const modeError = yield* link.setSharingMode("view-only", callerSession).pipe(Effect.flip);
      assert.equal(applyError.message, "Example Corp's policy does not allow T3 Connect.");
      assert.equal(mintError._tag, "ManagedPolicyRefusedError");
      assert.equal(modeError._tag, "ManagedPolicyRefusedError");
    }).pipe(
      Effect.provide(
        CloudLink.layerWithAwarenessCatchUp().pipe(
          Layer.provideMerge(EnvironmentKeys.layer),
          Layer.provideMerge(layerDependencies),
        ),
      ),
    );
  }),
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
    ({ unlink, linkFromHostRequest, secrets }) =>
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
        yield* unlink();
        assert.isTrue(Option.isNone(yield* secrets.get(CLOUD_HOST_REQUEST_SECRET)));
        assert.deepEqual(seenUrls, ["https://relay.test/v1/host-requests/hr_pending_1/cancel"]);

        // An in-flight host enrollment step that lost the race to unlink must not contact the relay.
        assert.isFalse(
          yield* linkFromHostRequest("http://127.0.0.1:3773", {
            relayUrl: "https://relay.test",
            requestId: "hr_pending_1",
            challenge: "stale-challenge",
          }),
        );
        assert.deepEqual(seenUrls, ["https://relay.test/v1/host-requests/hr_pending_1/cancel"]);

        // If unlink removes the request while `/link` is in flight, local credentials must not be installed.
        yield* secrets.set(CLOUD_HOST_REQUEST_SECRET, makeRecord("hr_pending_2"));
        assert.isFalse(
          yield* linkFromHostRequest("http://127.0.0.1:3773", {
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
  withService({ failWriteOf: CLOUD_ENDPOINT_RUNTIME_CONFIG }, ({ applyRelayConfig, secrets }) =>
    Effect.gen(function* () {
      yield* Effect.forEach(
        [
          RELAY_URL_SECRET,
          RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
          HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
          PUBLISH_AGENT_ACTIVITY_SECRET,
          CLOUD_MINT_PUBLIC_KEY,
          CLOUD_LINKED_USER_ID,
        ],
        (name) => secrets.remove(name),
      );
      const error = yield* applyRelayConfig({
        relayUrl: "https://relay.test",
        cloudUserId: "cloud-user-2",
        environmentCredential: "t3env_new_credential",
        cloudMintPublicKey: cloudMintKeys.publicKey,
        endpointRuntime: { providerKind: "cloudflare_tunnel", connectorToken: "test-token" },
      }).pipe(Effect.flip);
      assert.strictEqual(error._tag, "CloudLinkInternalError");
      assert.isTrue(Option.isSome(yield* secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET)));
      assert.isTrue(Option.isNone(yield* secrets.get(CLOUD_LINKED_USER_ID)));
    }),
  ),
);
