import * as HttpServer from "effect/http/HttpServer";
import {
  RelayClientAuth,
  RelayClientPrincipal,
  type RelayClientDeviceRecord,
} from "@t3tools/contracts/relay";
import * as EnvironmentLinker from "../environments/EnvironmentLinker.ts";
import * as RelayTokens from "../auth/RelayTokens.ts";
import * as Devices from "../agentActivity/Devices.ts";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";
import { createClerkClient, verifyToken } from "@clerk/backend";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as TestClock from "effect/testing/TestClock";
import { eq, isNull, sql } from "drizzle-orm";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { EnvironmentId } from "@t3tools/contracts";
import {
  RelayEnvironmentAuth,
  RelayApi,
  RelayListEnvironmentsResponse,
} from "@t3tools/contracts/relay";
import { RELAY_MANAGED_TUNNEL_RECOVERY_TYP, signRelayJwt } from "@t3tools/shared/relayJwt";

import {
  recoverEnvironmentTunnelRecord,
  registerEnvironmentTunnelRecovery,
  removeEnvironmentRegistrationRecord,
  unlinkEnvironmentRecord,
  verifyRelayClientBearerToken,
  verifyEnvironmentTunnelRecoveryProof,
} from "./Api.ts";
import * as RelayHttpApi from "./Api.ts";
import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import * as EnvironmentCredentials from "../environments/EnvironmentCredentials.ts";
import * as HeldHooks from "../hooks/HeldHooks.ts";
import * as HookInbox from "../hooks/HookInbox.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as ManagedEndpointAllocations from "../environments/ManagedEndpointAllocations.ts";
import * as ManagedEndpointProvider from "../environments/ManagedEndpointProvider.ts";
import * as HostRequests from "../environments/HostRequests.ts";
import * as ManagedTunnelLimits from "../environments/ManagedTunnelLimits.ts";
import * as T3ChatAccounts from "../t3chat/T3ChatAccounts.ts";
import { makePgliteRelayDb } from "../persistence/pgliteTestDb.ts";
import {
  relayEnvironmentCredentials,
  relayEnvironmentLinks,
  relayManagedEndpointAllocations,
} from "../persistence/schema.ts";

vi.mock("@clerk/backend", () => ({
  createClerkClient: vi.fn(),
  verifyToken: vi.fn(),
}));

const relaySettings: RelayConfiguration.RelayConfiguration["Service"] = {
  relayIssuer: "https://relay.example.test",
  apns: {
    teamId: "apns-team",
    keyId: "apns-key",
    privateKey: Redacted.make("apns-private-key"),
    bundleId: "com.example.t3",
    environment: "sandbox",
  },
  clerkSecretKey: Redacted.make("clerk-secret-key"),
  clerkPublishableKey: "pk_test_test",
  clerkJwtAudience: "t3-code-relay",
  apnsDeliveryJobSigningSecret: Redacted.make("apns-delivery-secret"),
  cloudMintPrivateKey: Redacted.make("cloud-mint-private-key"),
  cloudMintPublicKey: "cloud-mint-public-key",
  managedEndpointBaseDomain: undefined,
  managedEndpointNamespace: undefined,
};

describe("device listing compatibility", () => {
  it.effect("keeps v1 iOS-only while v2 returns every platform for the same account", () => {
    const iphone: RelayClientDeviceRecord = {
      deviceId: "iphone",
      label: "iPhone",
      platform: "ios",
      iosMajorVersion: 18,
      appVersion: "1.0.0",
      notifications: {
        enabled: true,
        notifyOnApproval: true,
        notifyOnInput: true,
        notifyOnCompletion: true,
        notifyOnFailure: true,
      },
      liveActivities: { enabled: true },
      updatedAt: "2026-09-09T00:00:00.000Z",
    };
    const android: RelayClientDeviceRecord = {
      ...iphone,
      deviceId: "android",
      label: "Android",
      platform: "android",
      iosMajorVersion: null,
      androidApiLevel: 36,
    };
    const layerHandlers = RelayHttpApi.layerClientApi.pipe(
      HttpRouter.provideRequest(
        Layer.mergeAll(
          Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {}),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(RelayDb.RelayTransactions, {}),
          Layer.mock(HookInbox.HookInbox, {}),
        ),
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
          NodeCryptoLayer.layer,
          Layer.mock(RelayTokens.RelayTokens, { resolveDpopAccessTokenScopes: () => null }),
          Layer.mock(EnvironmentLinker.EnvironmentLinker, {}),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(Devices.Devices, {
            listForUser: ({ userId }) => {
              expect(userId).toBe("user-1");
              return Effect.succeed([iphone, android]);
            },
          }),
          Layer.mock(T3ChatAccounts.T3ChatAccounts, { available: false }),
          Layer.mock(ManagedTunnelLimits.ManagedTunnelLimits, {}),
          Layer.mock(HostRequests.HostRequests, {}),
        ),
      ),
      Layer.provideMerge(
        Layer.succeed(RelayClientAuth, {
          clientBearer: (effect) =>
            Effect.provideService(effect, RelayClientPrincipal, {
              userId: "user-1",
              token: "test-token",
            }),
        }),
      ),
    );
    return Effect.gen(function* () {
      const app = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.client)).pipe(
              Layer.provide(layerHandlers),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        ),
        (app) => Effect.promise(() => app.dispose()),
      );
      for (const [version, devices] of [
        ["v1", [iphone]],
        ["v2", [iphone, android]],
      ] as const) {
        const response = yield* Effect.promise(() =>
          app.handler(
            new Request(`https://relay.example.test/${version}/client/devices`, {
              headers: { authorization: "Bearer test-token" },
            }),
          ),
        );
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect(yield* Effect.promise(() => response.json())).toEqual({ devices });
      }
    }).pipe(Effect.scoped);
  });
});

describe("Cloudflare rate-limit retry hint", () => {
  const provisioningFailed = (cause?: unknown) =>
    new ManagedEndpointProvider.ManagedEndpointProvisioningFailed({
      userId: "user-1",
      environmentId: "env-1",
      stage: "ensure-tunnel",
      ...(cause === undefined
        ? {}
        : {
            cause: new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
              operation: "list",
              cause,
            }),
          }),
    });

  const linkResponse = (failure: ManagedEndpointProvider.ManagedEndpointProvisioningFailed) => {
    const layerHandlers = RelayHttpApi.layerClientApi.pipe(
      HttpRouter.provideRequest(
        Layer.mergeAll(
          Layer.mock(EnvironmentCredentials.EnvironmentCredentials, {}),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(RelayDb.RelayTransactions, {}),
          Layer.mock(HookInbox.HookInbox, {}),
        ),
      ),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
          NodeCryptoLayer.layer,
          Layer.mock(RelayTokens.RelayTokens, { resolveDpopAccessTokenScopes: () => null }),
          Layer.mock(EnvironmentLinker.EnvironmentLinker, { link: () => Effect.fail(failure) }),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {}),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(Devices.Devices, {}),
          Layer.mock(T3ChatAccounts.T3ChatAccounts, { available: false }),
          Layer.mock(ManagedTunnelLimits.ManagedTunnelLimits, {}),
          Layer.mock(HostRequests.HostRequests, {}),
        ),
      ),
      Layer.provideMerge(
        Layer.succeed(RelayClientAuth, {
          clientBearer: (effect) =>
            Effect.provideService(effect, RelayClientPrincipal, {
              userId: "user-1",
              token: "test-token",
            }),
        }),
      ),
    );
    return Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.client)).pipe(
            Layer.provide(layerHandlers),
            Layer.provide(HttpServer.layerServices),
          ),
          { disableLogger: true },
        ),
      ),
      (app) => Effect.promise(() => app.dispose()),
    ).pipe(
      Effect.flatMap((app) =>
        Effect.promise(() =>
          app.handler(
            new Request("https://relay.example.test/v1/client/environment-links", {
              method: "POST",
              headers: { authorization: "Bearer test-token", "content-type": "application/json" },
              body: JSON.stringify({
                proof: "signed-proof",
                notificationsEnabled: true,
                liveActivitiesEnabled: true,
                managedTunnelsEnabled: true,
              }),
            }),
          ),
        ),
      ),
    );
  };

  it.effect("tells a link refused during a Cloudflare pause when to retry", () =>
    Effect.gen(function* () {
      const paused = yield* linkResponse(
        provisioningFailed(
          new ManagedEndpointProvider.CloudflareApiPaused({ retryAfterMillis: 24_100 }),
        ),
      );
      expect(paused.status).toBe(503);
      expect(paused.headers.get("retry-after")).toBe("25");

      const other = yield* linkResponse(provisioningFailed());
      expect(other.status).toBe(503);
      expect(other.headers.get("retry-after")).toBeNull();
    }).pipe(Effect.scoped),
  );
});

describe("relay client authentication", () => {
  it.effect("preserves the existing Clerk session JWT path", () =>
    Effect.gen(function* () {
      vi.mocked(verifyToken).mockResolvedValue({
        sub: "user_session",
        aud: relaySettings.clerkJwtAudience,
      } as never);

      expect(yield* verifyRelayClientBearerToken(relaySettings, "session-token")).toEqual({
        sub: "user_session",
        mode: "clerk_session_bearer",
      });
      expect(verifyToken).toHaveBeenCalledWith("session-token", {
        secretKey: "clerk-secret-key",
        audience: relaySettings.clerkJwtAudience,
      });
      expect(createClerkClient).not.toHaveBeenCalled();
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          vi.mocked(verifyToken).mockReset();
          vi.mocked(createClerkClient).mockReset();
        }),
      ),
    ),
  );

  it.effect("falls back to Clerk OAuth token verification for the headless CLI", () =>
    Effect.gen(function* () {
      vi.mocked(verifyToken).mockRejectedValue(new Error("not a session JWT"));
      vi.mocked(createClerkClient).mockReturnValue({
        authenticateRequest: vi.fn().mockResolvedValue({
          isAuthenticated: true,
          toAuth: () => ({ userId: "user_oauth" }),
        }),
      } as never);

      expect(yield* verifyRelayClientBearerToken(relaySettings, "oauth-token")).toEqual({
        sub: "user_oauth",
        mode: "clerk_oauth_bearer",
      });
      expect(createClerkClient).toHaveBeenCalledWith({
        secretKey: "clerk-secret-key",
        publishableKey: "pk_test_test",
      });
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          vi.mocked(verifyToken).mockReset();
          vi.mocked(createClerkClient).mockReset();
        }),
      ),
    ),
  );
});

describe("relay environment authentication", () => {
  it.effect("preserves credential lookup persistence failures as internal errors", () => {
    const failure = new EnvironmentCredentials.EnvironmentCredentialAuthenticatePersistenceError({
      stage: "lookup-credential",
      cause: "database unavailable",
    });
    const credentials: EnvironmentCredentials.EnvironmentCredentials["Service"] = {
      create: () => Effect.die("unused create"),
      authenticate: () => Effect.fail(failure),
      revokeForEnvironmentPublicKey: () => Effect.die("unused revoke"),
      pruneRevoked: Effect.die("unused pruneRevoked"),
    };

    return Effect.gen(function* () {
      const auth = yield* RelayEnvironmentAuth;
      const error = yield* Effect.flip(
        auth.environmentBearer(Effect.succeed(HttpServerResponse.empty()), {
          credential: Redacted.make("environment-credential"),
          endpoint: {} as never,
          group: {} as never,
        }),
      );

      expect(Predicate.isTagged(error, "RelayInternalError")).toBe(true);
      if (Predicate.isTagged(error, "RelayInternalError")) {
        expect(error.reason).toBe("persistence_failed");
      }
    }).pipe(
      Effect.provideService(
        HttpServerRequest.HttpServerRequest,
        HttpServerRequest.fromWeb(new Request("https://relay.test/v1/server/link")),
      ),
      Effect.provideService(HttpServerRequest.ParsedSearchParams, {}),
      Effect.provideService(HttpRouter.RouteContext, {
        params: {},
        route: {} as never,
      }),
      Effect.provide(
        RelayHttpApi.layerEnvironmentAuth.pipe(
          Layer.provide(Layer.succeed(EnvironmentCredentials.EnvironmentCredentials, credentials)),
        ),
      ),
      Effect.scoped,
    );
  });
});

function layerRelayUnlinkTest(input?: {
  readonly withTransaction?: RelayDb.RelayTransactions["Service"]["withTransaction"];
  readonly getForUser?: EnvironmentLinks.EnvironmentLinks["Service"]["getForUser"];
  readonly revokeForUser?: EnvironmentLinks.EnvironmentLinks["Service"]["revokeForUser"];
  readonly getRegistrationState?: EnvironmentLinks.EnvironmentLinks["Service"]["getRegistrationState"];
  readonly revokeCredential?: EnvironmentCredentials.EnvironmentCredentials["Service"]["revokeForEnvironmentPublicKey"];
  readonly prepareDeprovision?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["prepareDeprovision"];
  readonly deprovision?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["deprovision"];
  readonly provision?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["provision"];
  readonly reconcileOrigin?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["reconcileOrigin"];
  readonly release?: ManagedEndpointProvider.ManagedEndpointProvider["Service"]["release"];
  readonly clearInbox?: HookInbox.HookInbox["Service"]["clear"];
}) {
  return Layer.mergeAll(
    Layer.mock(HookInbox.HookInbox, {
      clear: input?.clearInbox ?? (() => Effect.void),
    }),
    Layer.succeed(
      RelayDb.RelayTransactions,
      RelayDb.RelayTransactions.of({
        withTransaction: input?.withTransaction ?? ((effect) => effect),
      }),
    ),
    Layer.succeed(
      EnvironmentLinks.EnvironmentLinks,
      EnvironmentLinks.EnvironmentLinks.of({
        upsert: () => Effect.die("unused upsert"),
        listDeliveryUsersForEnvironment: () => Effect.die("unused listDeliveryUsersForEnvironment"),
        listForUser: () => Effect.die("unused listForUser"),
        getForUser: input?.getForUser ?? (() => Effect.succeed(null)),
        findActiveManagedForEnvironment: () => Effect.die("unused findActiveManagedForEnvironment"),
        updateLiveActivityPreference: () =>
          Effect.die("unexpected Live Activity preference update"),
        setHoldWebhooksWhileOffline: () => Effect.die("unused setHoldWebhooksWhileOffline"),
        getRegistrationState: input?.getRegistrationState ?? (() => Effect.succeed(null)),
        revokeForUser: input?.revokeForUser ?? (() => Effect.succeed(false)),
        pruneRevoked: Effect.die("unused pruneRevoked"),
      }),
    ),
    Layer.succeed(
      EnvironmentCredentials.EnvironmentCredentials,
      EnvironmentCredentials.EnvironmentCredentials.of({
        create: () => Effect.die("unused create"),
        authenticate: () => Effect.die("unused authenticate"),
        revokeForEnvironmentPublicKey: input?.revokeCredential ?? (() => Effect.succeed(false)),
        pruneRevoked: Effect.die("unused pruneRevoked"),
      }),
    ),
    Layer.succeed(
      ManagedEndpointProvider.ManagedEndpointProvider,
      ManagedEndpointProvider.ManagedEndpointProvider.of({
        provision: input?.provision ?? (() => Effect.die("unused provision")),
        reconcileOrigin: input?.reconcileOrigin ?? (() => Effect.succeed("ready")),
        prepareDeprovision: input?.prepareDeprovision ?? (() => Effect.succeed(null)),
        deprovision: input?.deprovision ?? (() => Effect.succeed(true)),
        release: input?.release ?? (() => Effect.die("unused release")),
      }),
    ),
  );
}

const linkedEnvironmentRecord = {
  environmentId: EnvironmentId.make("environment-1"),
  label: "Environment 1",
  endpoint: {
    httpBaseUrl: "https://environment-1.example.test/",
    wsBaseUrl: "wss://environment-1.example.test/ws",
    providerKind: "cloudflare_tunnel",
  },
  environmentPublicKey: "public-key",
  linkedAt: "2026-07-28T00:00:00.000Z",
  registrationId: "00000000-0000-4000-8000-0000000000a1",
} as const;

describe("relay managed tunnel recovery", () => {
  it.effect("binds recovery requests to the host, cloud user, and T3 service origin", () =>
    Effect.gen(function* () {
      const keyPair = NodeCrypto.generateKeyPairSync("ed25519", {
        privateKeyEncoding: { format: "pem", type: "pkcs8" },
        publicKeyEncoding: { format: "pem", type: "spki" },
      });
      const now = yield* DateTime.now;
      const issuedAt = Math.floor(now.epochMilliseconds / 1_000);
      const proof = yield* signRelayJwt({
        privateKey: keyPair.privateKey,
        typ: RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
        payload: {
          iss: "t3-env:environment-1",
          aud: "https://relay.example.test",
          sub: "environment-1",
          jti: "recovery-proof",
          iat: issuedAt,
          exp: issuedAt + 60,
          action: "recover",
          environmentId: "environment-1",
          cloudUserId: "user-1",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        },
      });
      const request = {
        action: "recover" as const,
        proof,
        userId: "user-1",
        environmentId: "environment-1",
        environmentPublicKey: keyPair.publicKey,
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      };

      yield* verifyEnvironmentTunnelRecoveryProof(request);

      const wrongOwner = yield* Effect.flip(
        verifyEnvironmentTunnelRecoveryProof({ ...request, userId: "user-2" }),
      );
      expect(wrongOwner).toMatchObject({ _tag: "Unauthorized" });

      const wrongOrigin = yield* Effect.flip(
        verifyEnvironmentTunnelRecoveryProof({
          ...request,
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 5432 },
        }),
      );
      expect(wrongOrigin).toMatchObject({ _tag: "Unauthorized" });

      const wrongAction = yield* Effect.flip(
        verifyEnvironmentTunnelRecoveryProof({
          action: "register",
          proof,
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: keyPair.publicKey,
          tunnelId: "existing-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      );
      expect(wrongAction).toMatchObject({ _tag: "Unauthorized" });
    }).pipe(
      Effect.provideService(RelayConfiguration.RelayConfiguration, relaySettings),
      Effect.provide(NodeCryptoLayer.layerSignature),
    ),
  );

  it.effect("rejects a signed registration proof for a different origin", () =>
    Effect.gen(function* () {
      const keyPair = NodeCrypto.generateKeyPairSync("ed25519", {
        privateKeyEncoding: { format: "pem", type: "pkcs8" },
        publicKeyEncoding: { format: "pem", type: "spki" },
      });
      const now = yield* DateTime.now;
      const issuedAt = Math.floor(now.epochMilliseconds / 1_000);
      const proof = yield* signRelayJwt({
        privateKey: keyPair.privateKey,
        typ: RELAY_MANAGED_TUNNEL_RECOVERY_TYP,
        payload: {
          iss: "t3-env:environment-1",
          aud: "https://relay.example.test",
          sub: "environment-1",
          jti: "registration-origin-proof",
          iat: issuedAt,
          exp: issuedAt + 60,
          action: "register",
          environmentId: "environment-1",
          cloudUserId: "user-1",
          tunnelId: "existing-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        },
      });

      const error = yield* Effect.flip(
        verifyEnvironmentTunnelRecoveryProof({
          action: "register",
          proof,
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: keyPair.publicKey,
          tunnelId: "existing-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 5432 },
        }),
      );

      expect(error).toMatchObject({ _tag: "Unauthorized" });
    }).pipe(
      Effect.provideService(RelayConfiguration.RelayConfiguration, relaySettings),
      Effect.provide(NodeCryptoLayer.layerSignature),
    ),
  );

  it.effect("registers recovery for an existing tunnel without provisioning it", () => {
    let recoveryEnabledFor: {
      readonly userId: string;
      readonly environmentId: string;
      readonly tunnelId: string;
      readonly environmentPublicKey: string;
      readonly origin: { readonly localHttpHost: string; readonly localHttpPort: number };
    } | null = null;

    return Effect.gen(function* () {
      expect(
        yield* registerEnvironmentTunnelRecovery({
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "public-key",
          tunnelId: "existing-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      ).toEqual({ status: "ready" });
      expect(recoveryEnabledFor).toEqual({
        userId: "user-1",
        environmentId: "environment-1",
        tunnelId: "existing-tunnel",
        environmentPublicKey: "public-key",
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      });
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerRelayUnlinkTest({
            getForUser: () => Effect.succeed(linkedEnvironmentRecord),
            provision: () => Effect.die("registration must not provision a tunnel"),
          }),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations)({
            enableRecovery: (input) =>
              Effect.sync(() => {
                recoveryEnabledFor = input;
                return true;
              }),
          }),
        ),
      ),
    );
  });

  it.effect("requests recovery without enabling a stale tunnel", () => {
    let recoveryEnabled = false;

    return Effect.gen(function* () {
      expect(
        yield* registerEnvironmentTunnelRecovery({
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "public-key",
          tunnelId: "deleted-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      ).toEqual({ status: "recovery_required" });
      expect(recoveryEnabled).toBe(false);
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerRelayUnlinkTest({
            getForUser: () => Effect.succeed(linkedEnvironmentRecord),
            reconcileOrigin: () => Effect.succeed("recovery_required"),
          }),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations)({
            enableRecovery: () =>
              Effect.sync(() => {
                recoveryEnabled = true;
                return true;
              }),
          }),
        ),
      ),
    );
  });

  it.effect("rejects recovery registration for a different environment key", () => {
    let recoveryEnabled = false;

    return Effect.gen(function* () {
      const error = yield* Effect.flip(
        registerEnvironmentTunnelRecovery({
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "different-public-key",
          tunnelId: "existing-tunnel",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      );

      expect(error).toMatchObject({ _tag: "Unauthorized" });
      expect(recoveryEnabled).toBe(false);
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerRelayUnlinkTest({
            getForUser: () => Effect.succeed(linkedEnvironmentRecord),
          }),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations)({
            enableRecovery: () =>
              Effect.sync(() => {
                recoveryEnabled = true;
                return true;
              }),
          }),
        ),
      ),
    );
  });

  it.effect("recovers a linked environment and marks its tunnel as recoverable", () => {
    let recoveryEnabledFor: {
      readonly userId: string;
      readonly environmentId: string;
      readonly tunnelId: string;
      readonly environmentPublicKey: string;
    } | null = null;
    const runtime = {
      providerKind: "cloudflare_tunnel" as const,
      connectorToken: "replacement-token",
      tunnelId: "replacement-tunnel",
    };

    return Effect.gen(function* () {
      expect(
        yield* recoverEnvironmentTunnelRecord({
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "public-key",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      ).toEqual({
        endpoint: linkedEnvironmentRecord.endpoint,
        endpointRuntime: runtime,
      });
      expect(recoveryEnabledFor).toEqual({
        userId: "user-1",
        environmentId: "environment-1",
        tunnelId: "replacement-tunnel",
        environmentPublicKey: "public-key",
        origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      });
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerRelayUnlinkTest({
            getForUser: () => Effect.succeed(linkedEnvironmentRecord),
            provision: () =>
              Effect.succeed({
                endpoint: linkedEnvironmentRecord.endpoint,
                runtime,
              }),
          }),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations)({
            enableRecovery: (input) =>
              Effect.sync(() => {
                recoveryEnabledFor = input;
                return true;
              }),
          }),
        ),
      ),
    );
  });

  it.effect("rejects a credential from a different environment owner", () => {
    let provisioned = false;

    return Effect.gen(function* () {
      const error = yield* Effect.flip(
        recoverEnvironmentTunnelRecord({
          userId: "user-1",
          environmentId: "environment-1",
          environmentPublicKey: "different-public-key",
          origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
        }),
      );
      expect(error).toMatchObject({ _tag: "Unauthorized" });
      expect(provisioned).toBe(false);
    }).pipe(
      Effect.provide(
        Layer.merge(
          layerRelayUnlinkTest({
            getForUser: () => Effect.succeed(linkedEnvironmentRecord),
            provision: () =>
              Effect.sync(() => {
                provisioned = true;
                return {
                  endpoint: linkedEnvironmentRecord.endpoint,
                  runtime: { providerKind: "cloudflare_tunnel", connectorToken: "token" },
                };
              }),
          }),
          Layer.mock(ManagedEndpointAllocations.ManagedEndpointAllocations)({
            enableRecovery: () => Effect.die("unused"),
          }),
        ),
      ),
    );
  });
});

describe("relay environment unlink", () => {
  it.effect(
    "drops the unlinked endpoint's held webhooks, even if clearing or teardown fails",
    () => {
      const cleared: Array<string> = [];
      const endpointKey = "0123456789abcdef";
      const unlink = (clearFails: boolean, teardownFails = false) =>
        unlinkEnvironmentRecord({
          userId: "user-1",
          environmentId: "environment-1",
          managedEndpointNamespace: "dev",
        }).pipe(
          Effect.provide(
            layerRelayUnlinkTest({
              getForUser: () => Effect.succeed(linkedEnvironmentRecord),
              revokeForUser: () => Effect.succeed(true),
              prepareDeprovision: () =>
                Effect.succeed({
                  userId: "user-1",
                  environmentId: "environment-1",
                  hostname: "dev-0123456789abcdef.example.test",
                  tunnelId: "tunnel-1",
                  tunnelName: `t3coderelay-managedendpoint-dev-${endpointKey}`,
                  dnsRecordId: "dns-1",
                  readyAt: "2026-07-28T00:00:00.000Z",
                  tunnelReleasedAt: null,
                  allocationId: "00000000-0000-4000-8000-0000000000b1",
                  origin: null,
                  updatedAt: "2026-07-28T00:00:00.000Z",
                  generation: 1,
                }),
              clearInbox: (input) =>
                clearFails
                  ? Effect.fail(
                      new HookInbox.HookInboxError({
                        operation: "clear",
                        endpointKey: input.endpointKey,
                        cause: new Error("unavailable"),
                      }),
                    )
                  : Effect.sync(() => void cleared.push(input.endpointKey)),
              ...(teardownFails
                ? {
                    deprovision: (input) =>
                      Effect.fail(
                        new ManagedEndpointProvider.ManagedEndpointDeprovisioningFailed({
                          userId: input.userId,
                          environmentId: input.environmentId,
                          stage: "delete-tunnel",
                          cause: new Error("unavailable"),
                        }),
                      ),
                  }
                : {}),
            }),
          ),
        );
      return Effect.gen(function* () {
        expect(yield* unlink(false)).toBe(true);
        expect(cleared).toEqual([endpointKey]);
        expect(yield* unlink(true)).toBe(true);
        // A later link under another key shares the inbox, so it is emptied before teardown can fail.
        yield* unlink(false, true).pipe(Effect.flip);
        expect(cleared).toEqual([endpointKey, endpointKey]);
      });
    },
  );

  it.effect("commits database revocation before deprovisioning the managed endpoint", () => {
    const calls: Array<string> = [];
    const deprovisionTarget = {
      userId: "user-1",
      environmentId: "environment-1",
      hostname: "environment-1.example.test",
      tunnelId: "tunnel-1",
      tunnelName: "environment-1-tunnel",
      dnsRecordId: "dns-1",
      readyAt: "2026-07-28T00:00:00.000Z",
      origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
      updatedAt: "generation-before-unlink",
      generation: 1,
      tunnelReleasedAt: null,
      allocationId: "00000000-0000-4000-8000-0000000000b1",
    } satisfies ManagedEndpointProvider.ManagedEndpointDeprovisionTarget;

    return Effect.gen(function* () {
      expect(
        yield* unlinkEnvironmentRecord({
          userId: "user-1",
          environmentId: "environment-1",
        }),
      ).toBe(true);
      expect(calls).toEqual([
        "prepare",
        "lookup",
        "transaction",
        "link",
        "credential",
        "deprovision",
      ]);
    }).pipe(
      Effect.provide(
        layerRelayUnlinkTest({
          withTransaction: (effect) => {
            calls.push("transaction");
            return effect;
          },
          getForUser: () =>
            Effect.sync(() => {
              calls.push("lookup");
              return linkedEnvironmentRecord;
            }),
          revokeForUser: () =>
            Effect.sync(() => {
              calls.push("link");
              return true;
            }),
          revokeCredential: () =>
            Effect.sync(() => {
              calls.push("credential");
              return true;
            }),
          prepareDeprovision: () =>
            Effect.sync(() => {
              calls.push("prepare");
              return deprovisionTarget;
            }),
          deprovision: (request) =>
            Effect.sync(() => {
              expect(request.target).toBe(deprovisionTarget);
              calls.push("deprovision");
              return true;
            }),
        }),
      ),
    );
  });
});

describe("relay environment registration removal", () => {
  const userId = "user-1";
  const environmentId = "environment-1";
  const key = { userId, environmentId };
  const linkRow = (forUserId: string, environmentPublicKey: string) => ({
    userId: forUserId,
    environmentId,
    environmentPublicKey,
    endpointHttpBaseUrl: "https://environment-1.example.test/",
    endpointWsBaseUrl: "wss://environment-1.example.test/ws",
    endpointProviderKind: "cloudflare_tunnel",
    createdAt: "2026-07-28T00:00:00.000Z",
    updatedAt: "2026-07-28T00:00:00.000Z",
  });

  // Real links, credentials and allocations on Postgres; only Cloudflare teardown is faked, using
  // the same fenced claim the real provider takes.
  const makeHarness = Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-07-28T00:00:00.000Z"));
    const { db, layer } = yield* makePgliteRelayDb;
    // The inbox key the relay derives from the account and environment, as a real allocation has.
    const { tunnelName } = yield* ManagedEndpointProvider.managedEndpointTunnelNameFor({
      namespace: "dev",
      ...key,
    }).pipe(Effect.provide(NodeCryptoLayer.layerDigest));
    const endpointKey = HeldHooks.endpointKeyForTunnelName("dev", tunnelName)!;
    const teardowns: Array<{ readonly tunnelId: string | null; readonly forced: boolean }> = [];
    const clears: Array<{ readonly endpointKey: string; readonly receivedThrough?: string }> = [];
    const state = {
      clearFails: false,
      teardownFails: false,
      // Runs between reading the allocation and claiming it, like a concurrent provisioning write.
      beforeClaim: Effect.void,
    };
    const layerStores = Layer.mergeAll(
      EnvironmentLinks.layer,
      EnvironmentCredentials.layer.pipe(Layer.provide(NodeCryptoLayer.layer)),
      RelayDb.RelayTransactions.layer,
      ManagedEndpointAllocations.layer,
    ).pipe(Layer.provideMerge(layer));
    const layerProvider = Layer.effect(
      ManagedEndpointProvider.ManagedEndpointProvider,
      Effect.gen(function* () {
        const allocations = yield* ManagedEndpointAllocations.ManagedEndpointAllocations;
        const failed = (input: { readonly userId: string; readonly environmentId: string }) =>
          new ManagedEndpointProvider.ManagedEndpointDeprovisioningFailed({
            ...input,
            stage: "delete-tunnel",
            cause: new Error("unavailable"),
          });
        return ManagedEndpointProvider.ManagedEndpointProvider.of({
          provision: () => Effect.die("unused provision"),
          reconcileOrigin: () => Effect.die("unused reconcileOrigin"),
          release: () => Effect.die("unused release"),
          prepareDeprovision: (input) => allocations.get(input).pipe(Effect.orDie),
          deprovision: Effect.fnUntraced(function* (input) {
            const target = input.target ?? null;
            if (target === null) return true;
            yield* state.beforeClaim;
            state.beforeClaim = Effect.void;
            const generation = yield* allocations
              .claimDeprovision({
                ...input,
                allocationId: target.allocationId,
                generation: target.generation,
              })
              .pipe(Effect.orDie);
            if (generation === null) return false;
            teardowns.push({ tunnelId: target.tunnelId, forced: input.forceDisconnect === true });
            if (state.teardownFails) return yield* failed(input);
            return yield* allocations
              .removeClaimed({ ...input, allocationId: target.allocationId, generation })
              .pipe(Effect.orDie);
          }),
        });
      }),
    ).pipe(Layer.provide(layerStores));
    const services = yield* Layer.build(
      Layer.mergeAll(
        layerStores,
        layerProvider,
        NodeCryptoLayer.layerDigest,
        Layer.mock(HookInbox.HookInbox, {
          clear: (input) =>
            state.clearFails
              ? Effect.fail(
                  new HookInbox.HookInboxError({
                    operation: "clear",
                    endpointKey: input.endpointKey,
                    cause: new Error("unavailable"),
                  }),
                )
              : Effect.sync(() => void clears.push(input)),
        }),
      ),
    );
    const remove = (registrationId: string, forUserId = userId) =>
      removeEnvironmentRegistrationRecord({
        userId: forUserId,
        environmentId,
        registrationId,
        managedEndpointNamespace: "dev",
      }).pipe(Effect.provide(services));
    const credentials = Effect.service(EnvironmentCredentials.EnvironmentCredentials).pipe(
      Effect.provide(services),
    );
    const reserveAllocation = (tunnelId: string) =>
      Effect.promise(() =>
        db
          .insert(relayManagedEndpointAllocations)
          .values({
            ...key,
            hostname: "environment-1.example.test",
            tunnelId,
            tunnelName,
            generation: 3,
            createdAt: "2026-07-28T00:00:00.000Z",
            updatedAt: "2026-07-28T00:00:00.000Z",
          })
          .returning(),
      ).pipe(Effect.map(([allocation]) => allocation!));
    const registration = Effect.promise(() =>
      db.select().from(relayEnvironmentLinks).where(eq(relayEnvironmentLinks.userId, userId)),
    ).pipe(Effect.map(([row]) => row!));
    const otherAccountLink = Effect.promise(() =>
      db.select().from(relayEnvironmentLinks).where(eq(relayEnvironmentLinks.userId, "user-2")),
    ).pipe(Effect.map(([row]) => row!));
    const activeCredentials = Effect.promise(() =>
      db
        .select()
        .from(relayEnvironmentCredentials)
        .where(isNull(relayEnvironmentCredentials.revokedAt)),
    ).pipe(Effect.map((rows) => rows.length));
    const allocations = Effect.service(ManagedEndpointAllocations.ManagedEndpointAllocations).pipe(
      Effect.provide(services),
    );
    const allocationIds = Effect.promise(() =>
      db.select().from(relayManagedEndpointAllocations),
    ).pipe(Effect.map((rows) => rows.map((row) => row.allocationId)));
    return {
      db,
      endpointKey,
      state,
      teardowns,
      clears,
      remove,
      credentials,
      allocations,
      reserveAllocation,
      registration,
      otherAccountLink,
      activeCredentials,
      allocationIds,
    };
  });

  it.effect(
    "revokes only the confirmed registration and never touches a newer one on a late retry",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness;
        yield* Effect.promise(() =>
          h.db
            .insert(relayEnvironmentLinks)
            .values([linkRow(userId, "key-1"), linkRow("user-2", "key-2")]),
        );
        const credentials = yield* h.credentials;
        yield* credentials.create({ environmentId, environmentPublicKey: "key-1" });
        const first = yield* h.reserveAllocation("tunnel-1");
        const r1 = (yield* h.registration).registrationId;

        expect(yield* h.remove("00000000-0000-4000-8000-000000000000")).toBe("stale");
        expect(yield* h.remove("not-a-registration-id")).toBe("stale");
        expect(yield* h.remove(r1, "user-3")).toBe("already_absent");
        expect(yield* h.remove(r1, "user-2")).toBe("stale");
        expect((yield* h.registration).revokedAt).toBeNull();
        expect(h.teardowns).toEqual([]);

        // A failed inbox clear leaves the teardown to the retry.
        h.state.clearFails = true;
        yield* TestClock.adjust("1 minute");
        expect(yield* h.remove(r1)).toBe("revoked_teardown_incomplete");
        const revoked = yield* h.registration;
        expect(revoked).toMatchObject({ cleanupAllocationId: first.allocationId });
        expect(yield* h.activeCredentials).toBe(0);
        expect(h.teardowns).toEqual([]);
        expect(yield* h.allocationIds).toEqual([first.allocationId]);

        h.state.clearFails = false;
        h.state.teardownFails = true;
        expect(yield* h.remove(r1)).toBe("revoked_teardown_incomplete");
        const bounded = { endpointKey: h.endpointKey, receivedThrough: revoked.revokedAt };
        expect(h.clears).toEqual([bounded]);

        h.state.teardownFails = false;
        expect(yield* h.remove(r1)).toBe("revoked");
        expect(h.clears).toEqual([bounded, bounded]);
        expect(h.teardowns).toEqual([
          { tunnelId: "tunnel-1", forced: true },
          { tunnelId: "tunnel-1", forced: true },
        ]);
        expect(yield* h.allocationIds).toEqual([]);

        // Re-added: a fresh allocation is reserved before the new link row is written. Same
        // generation as the old one, so only the allocation id tells them apart.
        const second = yield* h.reserveAllocation("tunnel-2");
        const allocations = yield* h.allocations;
        expect(
          yield* allocations.claimDeprovision({
            ...key,
            allocationId: first.allocationId,
            generation: second.generation,
          }),
        ).toBeNull();
        const teardownsBefore = h.teardowns.length;
        expect(yield* h.remove(r1)).toBe("revoked");
        // Only the old registration's bounded clear repeats; the new allocation is untouched.
        expect(h.teardowns).toHaveLength(teardownsBefore);
        expect(h.clears.at(-1)).toEqual(bounded);
        yield* Effect.promise(() =>
          h.db
            .update(relayEnvironmentLinks)
            .set({
              revokedAt: null,
              registrationId: sql`gen_random_uuid()`,
              cleanupAllocationId: null,
            })
            .where(eq(relayEnvironmentLinks.userId, userId)),
        );
        yield* credentials.create({ environmentId, environmentPublicKey: "key-1" });
        const r2 = (yield* h.registration).registrationId;
        h.clears.length = 0;
        h.teardowns.length = 0;

        expect(yield* h.remove(r1)).toBe("stale");
        expect(
          yield* credentials.revokeForEnvironmentPublicKey({
            environmentId,
            environmentPublicKey: "key-1",
          }),
        ).toBe(false);
        expect(yield* h.activeCredentials).toBe(1);
        expect((yield* h.registration).registrationId).toBe(r2);
        expect(yield* h.allocationIds).toEqual([second.allocationId]);
        expect(h.teardowns).toEqual([]);
        expect(h.clears).toEqual([]);

        expect(yield* h.remove(r2)).toBe("revoked");
        expect(h.teardowns).toEqual([{ tunnelId: "tunnel-2", forced: true }]);
        expect(yield* h.remove(r1)).toBe("already_absent");
        expect((yield* h.otherAccountLink).revokedAt).toBeNull();
      }).pipe(Effect.scoped),
  );

  it.effect("clears a removed registration's held webhooks even when it has no allocation", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness;
      yield* Effect.promise(() =>
        h.db.insert(relayEnvironmentLinks).values(linkRow(userId, "key-1")),
      );
      const r1 = (yield* h.registration).registrationId;
      h.state.clearFails = true;
      expect(yield* h.remove(r1)).toBe("revoked_teardown_incomplete");
      const { revokedAt } = yield* h.registration;
      h.state.clearFails = false;
      expect(yield* h.remove(r1)).toBe("revoked");
      expect(h.clears).toEqual([{ endpointKey: h.endpointKey, receivedThrough: revokedAt }]);
      expect(h.teardowns).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect("a revival by a worker that predates registration ids still makes a new one", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness;
      // The upsert shape of relay workers released before registration ids existed.
      const previousWorkerLink = (now: string) =>
        Effect.promise(() =>
          h.db
            .insert(relayEnvironmentLinks)
            .values({
              userId,
              environmentId,
              holdWebhooksWhileOffline: false,
              environmentLabel: "Environment 1",
              environmentPublicKey: "key-1",
              endpointHttpBaseUrl: "https://environment-1.example.test/",
              endpointWsBaseUrl: "wss://environment-1.example.test/ws",
              endpointProviderKind: "cloudflare_tunnel",
              notificationsEnabled: true,
              liveActivitiesEnabled: true,
              managedTunnelsEnabled: true,
              createdByDeviceId: null,
              revokedAt: null,
              createdAt: now,
              updatedAt: now,
            })
            .onConflictDoUpdate({
              target: [relayEnvironmentLinks.userId, relayEnvironmentLinks.environmentId],
              set: {
                environmentPublicKey: "key-1",
                environmentLabel: "Environment 1",
                endpointHttpBaseUrl: "https://environment-1.example.test/",
                endpointWsBaseUrl: "wss://environment-1.example.test/ws",
                endpointProviderKind: "cloudflare_tunnel",
                notificationsEnabled: true,
                liveActivitiesEnabled: true,
                managedTunnelsEnabled: true,
                createdByDeviceId: null,
                revokedAt: null,
                updatedAt: now,
                holdWebhooksWhileOffline: false,
              },
            }),
        );
      yield* previousWorkerLink("2026-07-28T00:00:00.000Z");
      const first = yield* h.registration;
      yield* h.reserveAllocation("tunnel-1");
      yield* TestClock.adjust("1 minute");
      expect(yield* h.remove(first.registrationId)).toBe("revoked");

      yield* previousWorkerLink("2026-07-28T00:02:00.000Z");
      const revived = yield* h.registration;
      expect(revived.revokedAt).toBeNull();
      expect(revived.registrationId).not.toBe(first.registrationId);
      expect(revived.createdAt).toBe("2026-07-28T00:02:00.000Z");
      expect(revived.cleanupAllocationId).toBeNull();
      expect(yield* h.remove(first.registrationId)).toBe("stale");
      expect(yield* h.registration).toEqual(revived);

      yield* previousWorkerLink("2026-07-28T00:03:00.000Z");
      expect(yield* h.registration).toMatchObject({
        registrationId: revived.registrationId,
        createdAt: revived.createdAt,
        updatedAt: "2026-07-28T00:03:00.000Z",
      });
    }).pipe(Effect.scoped),
  );

  it.effect("finishes on retry when a concurrent refresh moves the allocation's generation", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness;
      yield* Effect.promise(() =>
        h.db.insert(relayEnvironmentLinks).values(linkRow(userId, "key-1")),
      );
      yield* h.reserveAllocation("tunnel-1");
      h.state.beforeClaim = Effect.promise(() =>
        h.db
          .update(relayManagedEndpointAllocations)
          .set({ generation: sql`${relayManagedEndpointAllocations.generation} + 1` }),
      ).pipe(Effect.asVoid);
      const r1 = (yield* h.registration).registrationId;
      expect(yield* h.remove(r1)).toBe("revoked_teardown_incomplete");
      expect(h.teardowns).toEqual([]);
      expect(yield* h.remove(r1)).toBe("revoked");
      expect(h.teardowns).toEqual([{ tunnelId: "tunnel-1", forced: true }]);
      expect(yield* h.allocationIds).toEqual([]);
    }).pipe(Effect.scoped),
  );
});

const decodeEnvironmentList = Schema.decodeEffect(RelayListEnvironmentsResponse);

describe("relay environment registration removal route", () => {
  it.effect("answers an unknown or malformed registration with an outcome, not an error", () => {
    const layerStores = layerRelayUnlinkTest({
      getRegistrationState: () =>
        Effect.succeed({
          registrationId: "00000000-0000-4000-8000-0000000000a1",
          revokedAt: "2026-07-28T00:00:00.000Z",
          cleanupAllocationId: null,
        }),
    });
    const layerHandlers = RelayHttpApi.layerClientApi.pipe(
      HttpRouter.provideRequest(layerStores),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
          NodeCryptoLayer.layer,
          Layer.mock(RelayTokens.RelayTokens, { resolveDpopAccessTokenScopes: () => null }),
          Layer.mock(EnvironmentLinker.EnvironmentLinker, {}),
          Layer.mock(Devices.Devices, {}),
          Layer.mock(T3ChatAccounts.T3ChatAccounts, { available: false }),
          Layer.mock(ManagedTunnelLimits.ManagedTunnelLimits, {}),
          Layer.mock(HostRequests.HostRequests, {}),
          layerStores,
        ),
      ),
      Layer.provideMerge(
        Layer.succeed(RelayClientAuth, {
          clientBearer: (effect) =>
            Effect.provideService(effect, RelayClientPrincipal, {
              userId: "user-1",
              token: "test-token",
            }),
        }),
      ),
    );
    return Effect.gen(function* () {
      const app = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.client)).pipe(
              Layer.provide(layerHandlers),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        ),
        (app) => Effect.promise(() => app.dispose()),
      );
      for (const [registrationId, outcome] of [
        ["not-a-registration-id", "already_absent"],
        ["00000000-0000-4000-8000-0000000000a1", "revoked"],
      ] as const) {
        const response = yield* Effect.promise(() =>
          app.handler(
            new Request(
              `https://relay.example.test/v1/client/environment-links/environment-1/registrations/${registrationId}`,
              { method: "DELETE", headers: { authorization: "Bearer test-token" } },
            ),
          ),
        );
        expect(response.status).toBe(200);
        expect(yield* Effect.promise(() => response.json())).toEqual({ outcome });
      }
      // A new client still reads a list from a relay that predates registration ids.
      const { registrationId: _, ...previousRelayRecord } = linkedEnvironmentRecord;
      const decoded = yield* decodeEnvironmentList({
        environments: [previousRelayRecord],
      });
      expect(decoded.environments[0]?.registrationId).toBeUndefined();
    }).pipe(Effect.scoped);
  });
});

describe("host request creation rate limiting", () => {
  it.effect("rejects rate-limited client IPs before invoking host request creation", () => {
    let createCalls = 0;
    const seenKeys: Array<string> = [];
    const layerHandlers = RelayHttpApi.layerHostEnrollmentApi.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
          Layer.mock(HostRequests.HostRequests, {
            create: () =>
              Effect.sync(() => {
                createCalls += 1;
                throw new Error("should not reach hostRequests.create");
              }),
          }),
          Layer.succeed(HostRequests.HostRequestRateLimiter, {
            allowCreate: (key) =>
              Effect.sync(() => {
                seenKeys.push(key);
                return false;
              }),
          }),
        ),
      ),
    );
    return Effect.gen(function* () {
      const app = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            HttpApiBuilder.layer(HttpApi.make("RelayApi").add(RelayApi.groups.hostEnrollment)).pipe(
              Layer.provide(layerHandlers),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        ),
        (app) => Effect.promise(() => app.dispose()),
      );
      const response = yield* Effect.promise(() =>
        app.handler(
          new Request("https://relay.example.test/v1/host-requests", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "cf-connecting-ip": "203.0.113.10",
            },
            body: JSON.stringify({ proof: "unverified-proof" }),
          }),
        ),
      );
      expect(response.status).toBe(429);
      expect(response.headers.get("retry-after")).toBe(
        String(HostRequests.HOST_REQUEST_CREATE_RATE_LIMIT.periodSeconds),
      );
      expect(seenKeys).toEqual(["203.0.113.10"]);
      expect(createCalls).toBe(0);
    }).pipe(Effect.scoped);
  });
});
