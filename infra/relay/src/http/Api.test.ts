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
import * as Redacted from "effect/Redacted";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import { EnvironmentId } from "@t3tools/contracts";
import { RelayEnvironmentAuth, RelayApi } from "@t3tools/contracts/relay";
import { RELAY_MANAGED_TUNNEL_RECOVERY_TYP, signRelayJwt } from "@t3tools/shared/relayJwt";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";

import {
  recoverEnvironmentTunnelRecord,
  registerEnvironmentTunnelRecovery,
  unlinkEnvironmentRecord,
  verifyRelayClientBearerToken,
  verifyEnvironmentTunnelRecoveryProof,
} from "./Api.ts";
import * as RelayHttpApi from "./Api.ts";
import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import * as EnvironmentCredentials from "../environments/EnvironmentCredentials.ts";
import * as HookInbox from "../hooks/HookInbox.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as EnvironmentWakeClient from "../environments/EnvironmentWakeClient.ts";
import * as SandboxWake from "../environments/SandboxWake.ts";
import * as ManagedEndpointAllocations from "../environments/ManagedEndpointAllocations.ts";
import * as ManagedEndpointProvider from "../environments/ManagedEndpointProvider.ts";
import * as HostRequests from "../environments/HostRequests.ts";
import * as ManagedTunnelLimits from "../environments/ManagedTunnelLimits.ts";
import * as T3ChatAccounts from "../t3chat/T3ChatAccounts.ts";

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

const fakeEmptyRelayDb = Layer.succeed(RelayDb.RelayDb, {
  select: () => ({
    from: () => ({
      where: () => ({
        limit: () => Effect.succeed([]),
      }),
    }),
  }),
} as unknown as RelayDb.RelayDb["Service"]);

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
          EnvironmentWakeClient.layerNoop,
          SandboxWake.layerNoop,
          Layer.mock(HostRequests.HostRequests, {}),
          Layer.mock(HostRequests.AccountAddresses, {}),
          fakeEmptyRelayDb,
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

describe("sandbox ensure", () => {
  const ensureAs = (input: {
    readonly linkedEnvironmentIds?: ReadonlyArray<string>;
    readonly deletionPending?: boolean;
    readonly orgId?: string | null;
    readonly sandboxWake?: Partial<SandboxWake.SandboxWake["Service"]>;
  }) => {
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
          Layer.mock(RelayTokens.RelayTokens, {
            resolveDpopAccessTokenScopes: () => null,
            issueLinkChallenge: ({ userId, environmentId }) =>
              Effect.succeed(`grant:${userId}:${environmentId}`),
          }),
          Layer.mock(EnvironmentLinker.EnvironmentLinker, {}),
          Layer.mock(EnvironmentLinks.EnvironmentLinks, {
            getForUser: ({ userId, environmentId }) => {
              expect(userId).toBe("user-1");
              return Effect.succeed(
                input.linkedEnvironmentIds?.includes(environmentId)
                  ? ({
                      environmentId,
                      endpoint: { httpBaseUrl: "https://sandbox.example.test/" },
                    } as EnvironmentLinks.RelayLinkedEnvironmentRecord)
                  : null,
              );
            },
          }),
          Layer.succeed(RelayDb.RelayDb, {
            select: () => ({
              from: () => ({
                where: () => ({
                  limit: () => Effect.succeed(input.deletionPending ? [{ userId: "user-1" }] : []),
                }),
              }),
            }),
          } as unknown as RelayDb.RelayDb["Service"]),
          Layer.mock(ManagedEndpointProvider.ManagedEndpointProvider, {}),
          Layer.mock(Devices.Devices, {}),
          Layer.mock(T3ChatAccounts.T3ChatAccounts, { available: false }),
          Layer.mock(ManagedTunnelLimits.ManagedTunnelLimits, {}),
          Layer.mock(HostRequests.HostRequests, {}),
          Layer.succeed(SandboxWake.SandboxWake, {
            awaitReady:
              input.sandboxWake?.awaitReady ?? (() => Effect.die("unexpected sandbox wake")),
            ensureUnlinked:
              input.sandboxWake?.ensureUnlinked ??
              (() => Effect.succeed({ status: "unavailable" as const })),
            clear: input.sandboxWake?.clear ?? (() => Effect.void),
          }),
        ),
      ),
      Layer.provideMerge(
        Layer.succeed(RelayClientAuth, {
          clientBearer: (effect) =>
            Effect.provideService(effect, RelayClientPrincipal, {
              userId: "user-1",
              token: "test-token",
              ...(input.orgId === null ? {} : { orgId: input.orgId ?? "org_acme" }),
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
            new Request("https://relay.example.test/v1/sandbox/ensure", {
              method: "POST",
              headers: { authorization: "Bearer test-token", "content-type": "application/json" },
              // The account is the bearer's; a body naming another changes nothing.
              body: JSON.stringify({ userId: "user-2", linked: true, linkGrant: "forged" }),
            }),
          ),
        ),
      ),
      Effect.flatMap((response) =>
        Effect.promise(async () => ({ status: response.status, body: await response.json() })),
      ),
      Effect.scoped,
    );
  };
  const recordingEnsureUnlinked = (
    seen: Array<unknown>,
    answer: ReturnType<SandboxWake.SandboxWake["Service"]["ensureUnlinked"]>,
  ): Partial<SandboxWake.SandboxWake["Service"]> => ({
    ensureUnlinked: (request) => {
      seen.push(request);
      return answer;
    },
  });

  it.effect("answers unavailable on a relay without a wake worker", () =>
    Effect.gen(function* () {
      expect(yield* ensureAs({})).toEqual({
        status: 200,
        body: { status: "unavailable" },
      });
    }),
  );

  it.effect("refuses to recreate or wake a sandbox while account deletion is pending", () =>
    Effect.gen(function* () {
      const seen: Array<unknown> = [];
      const environmentId = sandboxEnvironmentIdForUser("user-1");
      expect(
        yield* ensureAs({
          deletionPending: true,
          sandboxWake: recordingEnsureUnlinked(seen, Effect.die("must not ensure")),
        }),
      ).toEqual({ status: 200, body: { status: "unavailable" } });
      expect(
        yield* ensureAs({
          deletionPending: true,
          linkedEnvironmentIds: [environmentId],
          sandboxWake: { awaitReady: () => Effect.die("must not wake") },
        }),
      ).toEqual({ status: 200, body: { status: "unavailable" } });
      expect(seen).toEqual([]);
    }),
  );

  it.effect("ensures the bearer's own sandbox and links it with a grant for its environment", () =>
    Effect.gen(function* () {
      const environmentId = sandboxEnvironmentIdForUser("user-1");
      const seen: Array<unknown> = [];
      const starting = { status: "starting" as const, environmentId };
      expect(
        yield* ensureAs({
          sandboxWake: recordingEnsureUnlinked(seen, Effect.succeed(starting)),
        }),
      ).toEqual({ status: 200, body: starting });
      // A link to some other environment does not count as the sandbox's link.
      expect(
        yield* ensureAs({
          linkedEnvironmentIds: ["env-laptop"],
          sandboxWake: recordingEnsureUnlinked(seen, Effect.succeed(starting)),
        }),
      ).toEqual({ status: 200, body: starting });
      const linkGrant = `grant:user-1:${environmentId}`;
      expect(seen).toEqual([
        { userId: "user-1", orgId: "org_acme", linkGrant },
        { userId: "user-1", orgId: "org_acme", linkGrant },
      ]);
    }),
  );

  it.effect("rejects unlinked sandbox ensure when the Clerk token carries no org_id", () =>
    Effect.gen(function* () {
      const seen: Array<unknown> = [];
      const response = yield* ensureAs({
        orgId: null,
        sandboxWake: recordingEnsureUnlinked(seen, Effect.die("must not ensure without orgId")),
      });
      expect(response.status).toBe(401);
      expect(seen).toEqual([]);
    }),
  );

  it.effect("answers ready for a linked sandbox only once its server answers", () =>
    Effect.gen(function* () {
      const environmentId = sandboxEnvironmentIdForUser("user-1");
      const woken: Array<SandboxWake.SandboxWakeTarget> = [];
      const ensureWhile = (readiness: SandboxWake.SandboxReadiness) =>
        ensureAs({
          linkedEnvironmentIds: [environmentId],
          sandboxWake: {
            awaitReady: (target) =>
              Effect.sync(() => {
                woken.push(target);
                return readiness;
              }),
          },
        });
      expect(yield* ensureWhile({ status: "starting" })).toEqual({
        status: 200,
        body: { status: "starting", environmentId },
      });
      expect(yield* ensureWhile({ status: "ready" })).toEqual({
        status: 200,
        body: { status: "ready", environmentId },
      });
      const failed = yield* ensureWhile({ status: "failed", reason: "timed_out" });
      expect(failed.status).toBe(500);
      expect(woken[0]).toEqual({
        userId: "user-1",
        environmentId,
        httpBaseUrl: "https://sandbox.example.test/",
      });
    }),
  );

  it.effect("reports a failed ensure as an internal error without its detail", () =>
    Effect.gen(function* () {
      const failed = yield* ensureAs({
        sandboxWake: recordingEnsureUnlinked(
          [],
          Effect.fail(
            new EnvironmentWakeClient.SandboxEnsureError({
              reason: "ensure_failed",
              cause: "daytona quota for org plana",
            }),
          ),
        ),
      });
      expect(failed.status).toBe(500);
      expect(failed.body).toMatchObject({ code: "internal_error", reason: "upstream_unavailable" });
      expect(JSON.stringify(failed.body)).not.toContain("quota");
    }),
  );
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
          EnvironmentWakeClient.layerNoop,
          SandboxWake.layerNoop,
          Layer.mock(HostRequests.HostRequests, {}),
          Layer.mock(HostRequests.AccountAddresses, {}),
          fakeEmptyRelayDb,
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
        revokeForUser: input?.revokeForUser ?? (() => Effect.succeed(false)),
      }),
    ),
    Layer.succeed(
      EnvironmentCredentials.EnvironmentCredentials,
      EnvironmentCredentials.EnvironmentCredentials.of({
        create: () => Effect.die("unused create"),
        authenticate: () => Effect.die("unused authenticate"),
        revokeForEnvironmentPublicKey: input?.revokeCredential ?? (() => Effect.succeed(false)),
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
          Layer.mock(RelayTokens.RelayTokens, { resolveDpopAccessTokenScopes: () => null }),
          Layer.mock(EnvironmentLinker.EnvironmentLinker, {}),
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

describe("link with a grant", () => {
  const unsignedJwt = (payload: object) =>
    [{ alg: "EdDSA", typ: "test" }, payload, "sig"]
      .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
      .join(".");
  const linkWithGrant = (
    grantFor: string | null,
    linked: Array<string>,
    options: { readonly allowRateLimit?: boolean; readonly clientIp?: string } = {},
  ) => {
    const seenKeys: Array<string> = [];
    const layerHandlers = RelayHttpApi.layerHostEnrollmentApi.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RelayConfiguration.RelayConfiguration, relaySettings),
          Layer.mock(HostRequests.HostRequests, {}),
          Layer.succeed(HostRequests.HostRequestRateLimiter, {
            allowCreate: (key) =>
              Effect.sync(() => {
                seenKeys.push(key);
                return options.allowRateLimit ?? true;
              }),
          }),
          Layer.mock(EnvironmentLinker.EnvironmentLinker, {
            link: ({ userId }) =>
              Effect.sync(() => {
                linked.push(userId);
                return {
                  environmentId: EnvironmentId.make("env-sandbox"),
                  endpoint: {
                    httpBaseUrl: "https://sandbox.example.test/",
                    wsBaseUrl: "wss://sandbox.example.test/",
                    providerKind: "cloudflare_tunnel" as const,
                  },
                  endpointRuntime: null,
                  environmentCredential: "t3env_credential",
                };
              }),
          }),
        ),
      ),
    );
    return Effect.acquireRelease(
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
    ).pipe(
      Effect.flatMap((app) =>
        Effect.promise(async () => {
          const response = await app.handler(
            new Request("https://relay.example.test/v1/host/environment-links", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...(options.clientIp ? { "cf-connecting-ip": options.clientIp } : {}),
              },
              body: JSON.stringify({
                // The linker verifies both signatures; the handler only reads whom the grant names.
                proof: unsignedJwt({
                  challenge: unsignedJwt(
                    grantFor === null
                      ? { sub: "user-9" }
                      : { sub: grantFor, environmentId: "env-sandbox" },
                  ),
                }),
                notificationsEnabled: true,
                liveActivitiesEnabled: true,
                managedTunnelsEnabled: true,
              }),
            }),
          );
          return {
            status: response.status,
            retryAfter: response.headers.get("retry-after"),
            body: await response.json(),
            seenKeys,
          };
        }),
      ),
      Effect.scoped,
    );
  };

  it.effect("links the account the grant names, with no bearer", () =>
    Effect.gen(function* () {
      const linked: Array<string> = [];
      const result = yield* linkWithGrant("user-9", linked);
      expect(result.status).toBe(200);
      expect(result.body).toMatchObject({ cloudUserId: "user-9", environmentId: "env-sandbox" });
      expect(linked).toEqual(["user-9"]);
    }),
  );

  it.effect("refuses a challenge that is no grant before linking anything", () =>
    Effect.gen(function* () {
      const linked: Array<string> = [];
      const result = yield* linkWithGrant(null, linked);
      expect(result.status).toBe(400);
      expect(result.body).toMatchObject({ reason: "challenge_invalid" });
      expect(linked).toEqual([]);
    }),
  );

  it.effect("rejects rate-limited client IPs before invoking environment linking", () =>
    Effect.gen(function* () {
      const linked: Array<string> = [];
      const result = yield* linkWithGrant("user-9", linked, {
        allowRateLimit: false,
        clientIp: "198.51.100.7",
      });
      expect(result.status).toBe(429);
      expect(result.retryAfter).toBe(
        String(HostRequests.HOST_REQUEST_CREATE_RATE_LIMIT.periodSeconds),
      );
      expect(result.body).toMatchObject({ code: "host_request_rate_limited" });
      expect(result.seenKeys).toEqual(["198.51.100.7"]);
      expect(linked).toEqual([]);
    }),
  );
});

describe("isSandboxEnsurePath", () => {
  it("matches sandbox ensure paths and safely returns false for malformed URLs", () => {
    expect(RelayHttpApi.isSandboxEnsurePath("/v1/sandbox/ensure")).toBe(true);
    expect(RelayHttpApi.isSandboxEnsurePath("https://relay.example.test/v1/sandbox/ensure/")).toBe(
      true,
    );
    expect(RelayHttpApi.isSandboxEnsurePath("/v1/sandbox/ensure?foo=bar")).toBe(true);
    expect(RelayHttpApi.isSandboxEnsurePath("/v1/environments")).toBe(false);
    expect(RelayHttpApi.isSandboxEnsurePath("http://[::1")).toBe(false);
    expect(RelayHttpApi.isSandboxEnsurePath("http://example.com:notaport/v1/sandbox/ensure")).toBe(
      false,
    );
  });
});
