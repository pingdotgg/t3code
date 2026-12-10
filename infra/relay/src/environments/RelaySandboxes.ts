import { makeEnvironmentHttpApiClient } from "@t3tools/client-runtime/rpc";
import { EnvironmentId } from "@t3tools/contracts";
import {
  type EnvironmentWakeTarget,
  EnvironmentWakeRpcs,
  type SandboxAccountRequest,
  SandboxEnsureErrorReason as ContractSandboxEnsureErrorReason,
  type SandboxEnsureRequest,
  type SandboxEnsureResult,
  type SandboxEnsureRpcError,
} from "@t3tools/contracts/sandbox";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { eq } from "drizzle-orm";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import * as RpcSerialization from "effect/rpc/RpcSerialization";

import * as RelayTokens from "../auth/RelayTokens.ts";
import * as RelayDb from "../db.ts";
import { relayAccountDeletions } from "../persistence/schema.ts";
import * as EnvironmentLinks from "./EnvironmentLinks.ts";
import * as RelayPolicyProxy from "./RelayPolicyProxy.ts";

export const SandboxEnsureErrorReason = Schema.Literals([
  ...ContractSandboxEnsureErrorReason.literals,
  "timed_out",
  "rpc_failed",
  "deletion_lookup_failed",
  "org_required",
]);
export type SandboxEnsureErrorReason = typeof SandboxEnsureErrorReason.Type;

export class SandboxEnsureError extends Schema.TaggedError<SandboxEnsureError>()(
  "SandboxEnsureError",
  {
    reason: SandboxEnsureErrorReason,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Sandbox could not be ensured: ${this.reason}`;
  }
}

export interface SandboxRpcClient {
  readonly keepSandboxAwake: (
    request: SandboxAccountRequest,
  ) => Effect.Effect<void, SandboxEnsureRpcError | RpcClientError.RpcClientError>;
  readonly ensureSandbox: (
    request: SandboxEnsureRequest,
  ) => Effect.Effect<SandboxEnsureResult, SandboxEnsureRpcError | RpcClientError.RpcClientError>;
  readonly restartSandbox: (
    request: SandboxAccountRequest,
  ) => Effect.Effect<void, SandboxEnsureRpcError | RpcClientError.RpcClientError>;
  readonly deleteSandbox: (
    request: SandboxAccountRequest,
  ) => Effect.Effect<void, SandboxEnsureRpcError | RpcClientError.RpcClientError>;
}

/**
 * The relay's calls about an account's own sandbox. Stock relays use `layerNoop`: `available` is
 * `false`, keep-awake and delete are no-ops, and `ensureSandbox` answers `unavailable`.
 */
export class SandboxClient extends Context.Service<
  SandboxClient,
  {
    readonly available: boolean;
    /**
     * Holds off the idle pause of the account's sandbox, when the environment is that sandbox.
     * Best effort: a missed call only lets the sandbox pause sooner.
     */
    readonly keepSandboxAwake: (target: EnvironmentWakeTarget) => Effect.Effect<void>;
    /** Creates, wakes or re-links the account's own sandbox. */
    readonly ensureSandbox: (
      request: SandboxEnsureRequest,
    ) => Effect.Effect<SandboxEnsureResult, SandboxEnsureError>;
    readonly restartSandbox: (
      request: SandboxAccountRequest,
    ) => Effect.Effect<void, SandboxEnsureError>;
    readonly deleteSandbox: (
      request: SandboxAccountRequest,
    ) => Effect.Effect<void, SandboxEnsureError>;
    /** Schedules an effect to outlive the current HTTP response (via `ctx.waitUntil` in Workers). */
    readonly background: (effect: Effect.Effect<void>) => Effect.Effect<void>;
  }
>()("t3code-relay/environments/RelaySandboxes/SandboxClient") {}

export const layerNoop = Layer.succeed(
  SandboxClient,
  SandboxClient.of({
    available: false,
    keepSandboxAwake: Effect.fn("SandboxClient.keepSandboxAwake")(() => Effect.void),
    ensureSandbox: Effect.fn("SandboxClient.ensureSandbox")(() =>
      Effect.succeed({ status: "unavailable" as const }),
    ),
    restartSandbox: Effect.fn("SandboxClient.restartSandbox")(() => Effect.void),
    deleteSandbox: Effect.fn("SandboxClient.deleteSandbox")(() => Effect.void),
    background: Effect.fn("SandboxClient.background")(() => Effect.void),
  }),
);

/** A first call creates the sandbox and links it with its grant. */
const ENSURE_SANDBOX_RPC_TIMEOUT = Duration.seconds(60);
/** Covers the Worker's 30 s Daytona deadline and its lookup. */
const RESTART_SANDBOX_RPC_TIMEOUT = Duration.seconds(45);
const DELETE_SANDBOX_RPC_TIMEOUT = Duration.seconds(45);
const KEEP_SANDBOX_AWAKE_RPC_TIMEOUT = Duration.seconds(6);

const callWorker = <A>(
  call: Effect.Effect<A, SandboxEnsureRpcError | RpcClientError.RpcClientError>,
  timeout: Duration.Duration,
) =>
  call.pipe(
    Effect.timeoutOrElse({
      duration: timeout,
      orElse: () => Effect.fail(new SandboxEnsureError({ reason: "timed_out" })),
    }),
    Effect.catchTags({
      SandboxEnsureRpcError: (cause) =>
        Effect.fail(new SandboxEnsureError({ reason: cause.reason, cause })),
      RpcClientError: (cause) =>
        Effect.fail(new SandboxEnsureError({ reason: "rpc_failed", cause })),
    }),
    // A rejected service-binding fetch surfaces as a defect, not as an RPC error.
    Effect.catchDefect((cause) =>
      Effect.fail(new SandboxEnsureError({ reason: "rpc_failed", cause })),
    ),
  );

export const makeRpc = (
  client: SandboxRpcClient,
  background: (effect: Effect.Effect<void>) => Effect.Effect<void> = (effect) =>
    Effect.forkDetach(effect).pipe(Effect.asVoid),
): SandboxClient["Service"] =>
  SandboxClient.of({
    available: true,
    keepSandboxAwake: Effect.fn("SandboxClient.keepSandboxAwake")(function* (target) {
      if (target.environmentId !== sandboxEnvironmentIdForUser(target.userId)) return;
      yield* callWorker(
        client.keepSandboxAwake({ userId: target.userId }),
        KEEP_SANDBOX_AWAKE_RPC_TIMEOUT,
      ).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not keep the sandbox awake", {
            environmentId: target.environmentId,
            reason: error.reason,
          }),
        ),
      );
    }),
    ensureSandbox: Effect.fn("SandboxClient.ensureSandbox")((request) =>
      callWorker(client.ensureSandbox(request), ENSURE_SANDBOX_RPC_TIMEOUT),
    ),
    restartSandbox: Effect.fn("SandboxClient.restartSandbox")((request) =>
      callWorker(client.restartSandbox(request), RESTART_SANDBOX_RPC_TIMEOUT),
    ),
    deleteSandbox: Effect.fn("SandboxClient.deleteSandbox")((request) =>
      callWorker(client.deleteSandbox(request), DELETE_SANDBOX_RPC_TIMEOUT),
    ),
    background,
  });

export const layerRpc = (
  client: SandboxRpcClient,
  background?: (effect: Effect.Effect<void>) => Effect.Effect<void>,
) => Layer.succeed(SandboxClient, makeRpc(client, background));

export const hasPendingDeletion = Effect.fn("relay.sandboxes.has_pending_deletion")(function* (
  userId: string,
) {
  const deletions = yield* (yield* RelayDb.RelayDb)
    .select({ userId: relayAccountDeletions.userId })
    .from(relayAccountDeletions)
    .where(eq(relayAccountDeletions.userId, userId))
    .limit(1)
    .pipe(
      Effect.mapError(
        (cause) => new SandboxEnsureError({ reason: "deletion_lookup_failed", cause }),
      ),
    );
  return deletions.length > 0;
});

const SANDBOX_LINK_GRANT_TTL_SECONDS = 5 * 60;

/** Mints the grant an unlinked sandbox redeems to link itself to its account's environment. */
export const issueSandboxLinkGrant = Effect.fn("relay.sandboxes.issue_link_grant")(function* (
  userId: string,
  orgId: string,
) {
  const relayTokens = yield* RelayTokens.RelayTokens;
  const random = yield* SecureRandom.SecureRandom;
  const now = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
  return yield* relayTokens.issueLinkChallenge({
    userId,
    environmentId: sandboxEnvironmentIdForUser(userId),
    orgId,
    request: {
      notificationsEnabled: true,
      liveActivitiesEnabled: true,
      managedTunnelsEnabled: true,
    },
    jti: yield* random.uuidV4(),
    issuedAtEpochSeconds: now,
    expiresAtEpochSeconds: now + SANDBOX_LINK_GRANT_TTL_SECONDS,
  });
});
const SERVER_PROBE_TIMEOUT = Duration.seconds(5);

const serverAnswers = (httpBaseUrl: string, environmentId: EnvironmentId) =>
  makeEnvironmentHttpApiClient(httpBaseUrl).pipe(
    Effect.flatMap((client) => client.metadata.descriptor()),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    Effect.timeoutOption(SERVER_PROBE_TIMEOUT),
    Effect.map(Option.exists((descriptor) => descriptor.environmentId === environmentId)),
    Effect.orElseSucceed(() => false),
  );

/**
 * Ensures the signed-in account's own sandbox: if unlinked, mints a link grant, schedules
 * provisioning in `waitUntil`, and immediately returns `starting`; if linked, checks readiness
 * once and returns `ready` or schedules a wake in `waitUntil` and returns `starting`.
 */
export const ensureForAccount = Effect.fn("relay.sandboxes.ensure_for_account")(function* (input: {
  readonly userId: string;
  readonly orgId?: string | undefined;
}) {
  const { userId, orgId } = input;
  const sandboxes = yield* SandboxClient;
  if (!sandboxes.available) {
    return { status: "unavailable" as const };
  }
  if (yield* hasPendingDeletion(userId)) {
    return { status: "unavailable" as const };
  }
  const environmentId = sandboxEnvironmentIdForUser(userId);
  const links = yield* EnvironmentLinks.EnvironmentLinks;
  const link = yield* links.getForUser({ userId, environmentId });
  if (link === null) {
    if (orgId === undefined) {
      return yield* new SandboxEnsureError({ reason: "org_required" });
    }
    const linkGrant = yield* issueSandboxLinkGrant(userId, orgId);
    yield* sandboxes.background(
      sandboxes.ensureSandbox({ userId, orgId, linked: false, linkGrant }).pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Background unlinked sandbox ensure failed", {
            userId,
            environmentId,
            reason: error.reason,
          }),
        ),
        Effect.ignore,
      ),
    );
    return { status: "starting" as const, environmentId };
  }
  if (orgId !== undefined && link.selectedOrgId !== orgId) {
    yield* links.setSelectedOrgId({ userId, environmentId, selectedOrgId: orgId });
  }
  if (yield* serverAnswers(link.endpoint.httpBaseUrl, environmentId)) {
    return { status: "ready" as const, environmentId };
  }
  yield* sandboxes.background(
    sandboxes
      .ensureSandbox({
        userId,
        ...(orgId === undefined ? {} : { orgId }),
        linked: true,
      })
      .pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Background linked sandbox wake failed", {
            userId,
            environmentId,
            reason: error.reason,
          }),
        ),
        Effect.ignore,
      ),
  );
  return { status: "starting" as const, environmentId };
});

export const keepAwake = Effect.fn("relay.sandboxes.keep_awake")(function* (input: {
  readonly environmentId: string;
  readonly environmentPublicKey: string;
}) {
  const links = yield* EnvironmentLinks.EnvironmentLinks;
  const sandboxes = yield* SandboxClient;
  const owners = yield* links.findActiveManagedForEnvironment({
    environmentId: input.environmentId,
    environmentPublicKey: input.environmentPublicKey,
  });
  const environmentId = EnvironmentId.make(input.environmentId);
  yield* Effect.forEach(
    owners.filter((link) => sandboxEnvironmentIdForUser(link.userId) === input.environmentId),
    (link) => sandboxes.keepSandboxAwake({ userId: link.userId, environmentId }),
    { discard: true },
  );
});

export const getHostPolicy = Effect.fn("relay.sandboxes.get_host_policy")(function* (input: {
  readonly environmentId: string;
  readonly environmentPublicKey: string;
  readonly ifNoneMatch?: string | undefined;
}) {
  const policyProxy = Option.getOrUndefined(
    yield* Effect.serviceOption(RelayPolicyProxy.RelayPolicyProxy),
  );
  if (policyProxy === undefined) {
    return { _tag: "NotFound" as const };
  }
  const links = yield* EnvironmentLinks.EnvironmentLinks;
  const owners = yield* links.findActiveManagedForEnvironment({
    environmentId: input.environmentId,
    environmentPublicKey: input.environmentPublicKey,
  });
  const owner = owners.find(
    (link) => sandboxEnvironmentIdForUser(link.userId) === input.environmentId,
  );
  if (owner === undefined) {
    return { _tag: "NotFound" as const };
  }
  return yield* policyProxy.getForUser({
    userId: owner.userId,
    selectedOrgId: owner.selectedOrgId,
    ifNoneMatch: input.ifNoneMatch,
  });
});

/**
 * Binds `PlanaPolicyApi` via Worker service binding when `RELAY_POLICY_STACK` and
 * `PLANA_POLICY_INTERNAL_TOKEN` (or fallback `PLANA_POLICY_SIGNING_KEY`) are set, enabling
 * relay-vouched `GET /v1/host/policy`.
 */
export const makePolicyProxyLayer = Effect.fn("RelaySandboxes.makePolicyProxyLayer")(function* (
  runtimeContext: Alchemy.BaseRuntimeContext,
) {
  const stack = yield* Config.option(Config.NonEmptyString("RELAY_POLICY_STACK"));
  const internalToken = Option.filter(
    yield* Config.option(Config.Redacted("PLANA_POLICY_INTERNAL_TOKEN")),
    (value) => Redacted.value(value).trim().length > 0,
  );
  const signingKey = Option.filter(
    yield* Config.option(Config.Redacted("PLANA_POLICY_SIGNING_KEY")),
    (value) => Redacted.value(value).trim().length > 0,
  );
  const policyToken = Option.orElse(internalToken, () => signingKey);
  const clerkSecretKey = Option.filter(
    yield* Config.option(Config.Redacted("CLERK_SECRET_KEY")),
    (value) => Redacted.value(value).trim().length > 0,
  );
  if (Option.isNone(stack) || Option.isNone(policyToken) || Option.isNone(clerkSecretKey)) {
    return RelayPolicyProxy.layerNoop;
  }
  const fetchPolicyWorker = yield* Cloudflare.Workers.Fetch(
    yield* Cloudflare.Worker.ref("PlanaPolicyApi", { stack: stack.value }),
  );
  const policyClient = HttpClient.make((request) =>
    fetchPolicyWorker(request).pipe(
      Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
      Effect.mapError((reason) => new HttpClientError.HttpClientError({ reason })),
    ),
  );
  const secretKey = Redacted.value(clerkSecretKey.value);
  return Layer.effect(
    RelayPolicyProxy.RelayPolicyProxy,
    Effect.gen(function* () {
      const httpClient = yield* HttpClient.HttpClient;
      const resolveMemberships = RelayPolicyProxy.makeClerkOrgMembershipsResolver({
        clerkSecretKey: secretKey,
        httpClient,
      });
      return RelayPolicyProxy.makeLive({
        policyToken: policyToken.value,
        policyBaseUrl: "http://plana-policy/",
        policyClient,
        resolveOrgId: Effect.fn("RelaySandboxes.resolveOrgId")(function* ({
          userId,
          selectedOrgId,
        }) {
          // Verify current Clerk memberships so former members cannot read via a stale selectedOrgId.
          const memberships = yield* resolveMemberships(userId);
          if (memberships.length === 0) return null;
          if (selectedOrgId != null && memberships.includes(selectedOrgId)) return selectedOrgId;
          return memberships[0] ?? null;
        }),
      });
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));
});

export const layerBindings = Cloudflare.Workers.FetchBinding;

/**
 * Everything a relay adds to run account sandboxes. Without `RELAY_SANDBOX_WAKE_STACK` it gives
 * `layerNoop`.
 */
export const make = Effect.fnUntraced(function* (runtimeContext: Alchemy.BaseRuntimeContext) {
  const stack = yield* Config.option(Config.NonEmptyString("RELAY_SANDBOX_WAKE_STACK"));
  const policyProxyLayer = yield* makePolicyProxyLayer(runtimeContext);
  if (Option.isNone(stack)) {
    return Layer.mergeAll(layerNoop, policyProxyLayer);
  }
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
  const call = <A, E>(use: (client: SandboxRpcClient) => Effect.Effect<A, E>) =>
    RpcClient.make(EnvironmentWakeRpcs).pipe(
      Effect.flatMap(use),
      Effect.provide(protocol),
      Effect.scoped,
    );
  const sandboxLayer = layerRpc(
    {
      ensureSandbox: (request) => call((client) => client.ensureSandbox(request)),
      restartSandbox: (request) => call((client) => client.restartSandbox(request)),
      deleteSandbox: (request) => call((client) => client.deleteSandbox(request)),
      keepSandboxAwake: (request) => call((client) => client.keepSandboxAwake(request)),
    },
    (effect) =>
      Cloudflare.Workers.waitUntil(effect).pipe(
        Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
      ),
  );
  return Layer.mergeAll(sandboxLayer, policyProxyLayer);
});
