import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  RelayAccessTokenType,
  type RelayAgentActivityState,
  RelayDpopTokenExchangeGrantType,
  RelayEnvironmentConnectScope,
  RelayEnvironmentStatusScope,
  RelayJwtSubjectTokenType,
  type RelayManagedEndpointOrigin,
  RelayMobileClientId,
  RelayMobileRegistrationScope,
  type RelayPublicClientId,
  type RelayT3ChatLink,
} from "@t3tools/contracts/relay";
import { hostKeyThumbprint } from "@t3tools/shared/hostRequest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import * as CloudflareApiPause from "../../src/environments/CloudflareApiPause.ts";
import * as ManagedEndpointProvider from "../../src/environments/ManagedEndpointProvider.ts";
import * as ManagedEndpointReaper from "../../src/environments/ManagedEndpointReaper.ts";
import * as RelaySchema from "../../src/persistence/schema.ts";
import type * as Boundaries from "./Boundaries.ts";
import * as Crypto from "./Crypto.ts";
import * as Match from "./Match.ts";
import type * as Report from "./Report.ts";
import * as Runner from "./Runner.ts";
const encodeJson = (value: unknown) => JSON.stringify(value);

const step = (
  kind: string,
  summary: string,
  run: (state: Runner.StoryState) => Effect.Effect<void, Report.StepFailed>,
): Runner.StoryStep => ({ kind, summary, run });

const requireResponse = (
  state: Runner.StoryState,
): Effect.Effect<Runner.StoryResponse, Report.StepFailed> =>
  state.lastResponse !== undefined
    ? Effect.succeed(state.lastResponse)
    : Effect.fail(Runner.failStep({ message: "no HTTP response recorded yet" }));

const DEFAULT_DPOP: Runner.DpopRef = { _tag: "DpopRef", name: "default" };

// ── Core Story assertions, clock, crons, queues ─────────────────────────────────────────────

export const ok = (bodyMatcher?: unknown): Runner.StoryStep => status(200, bodyMatcher);

export const status = (expectedStatus: number, bodyMatcher?: unknown): Runner.StoryStep =>
  step(
    "status",
    bodyMatcher === undefined
      ? `${expectedStatus}`
      : `${expectedStatus} ${Match.summarize(bodyMatcher)}`,
    (state) =>
      Effect.gen(function* () {
        const res = yield* requireResponse(state);
        if (res.status !== expectedStatus) {
          return yield* Runner.failStep({
            label: "HTTP status",
            message: `expected HTTP ${expectedStatus}, got ${res.status}`,
            expected: String(expectedStatus),
            actual: String(res.status),
            detail: `body: ${Match.summarize(res.body)}`,
          });
        }
        if (bodyMatcher !== undefined && !Match.partial(bodyMatcher, res.body)) {
          return yield* Runner.failStep({
            label: "HTTP body",
            message: `HTTP ${res.status} body did not match`,
            expected: Match.summarize(bodyMatcher),
            actual: Match.summarize(res.body),
          });
        }
      }),
  );

export const header = (name: string, expected: string | RegExp | null): Runner.StoryStep =>
  step("header", `${name} = ${expected === null ? "absent" : Match.summarize(expected)}`, (state) =>
    Effect.gen(function* () {
      const res = yield* requireResponse(state);
      const actual = res.headers.get(name);
      if (expected === null) {
        if (actual !== null) {
          return yield* Runner.failStep({
            label: `header ${name}`,
            message: `expected header '${name}' to be absent`,
            expected: "absent",
            actual: encodeJson(actual),
          });
        }
        return;
      }
      const matched =
        expected instanceof RegExp ? actual !== null && expected.test(actual) : actual === expected;
      if (!matched) {
        return yield* Runner.failStep({
          label: `header ${name}`,
          message: `header '${name}' did not match`,
          expected: Match.summarize(expected),
          actual: actual === null ? "absent" : encodeJson(actual),
        });
      }
    }),
  );

export const response = <E = never>(
  label: string,
  check: (res: Runner.StoryResponse, state: Runner.StoryState) => void | Effect.Effect<void, E>,
): Runner.StoryStep =>
  step("response", label, (state) =>
    Effect.gen(function* () {
      const res = yield* requireResponse(state);
      const result = check(res, state);
      if (Effect.isEffect(result)) {
        yield* result.pipe(
          Effect.mapError((error) =>
            Runner.failStep({ message: error instanceof Error ? error.message : String(error) }),
          ),
        );
      }
    }),
  );

export const advance = (by: Duration.Input): Runner.StoryStep =>
  step("advance", `+${typeof by === "string" ? by : String(by)}`, () => TestClock.adjust(by));

export const cron = (): Runner.StoryStep =>
  step("cron", "run scheduled cron jobs", (state) => state.ctx.runCron().pipe(Effect.orDie));

/**
 * Runs one reaper sweep. While a Cloudflare operation is slowed, the clock advances only when every
 * call in flight waits on it, and the step fails if calls are still in flight after `within`.
 */
export const reap = (
  expected?: Record<string, unknown>,
  options?: { readonly within?: Duration.Input },
): Runner.StoryStep =>
  step(
    "reap",
    expected === undefined ? "sweep managed tunnels" : `sweep → ${Match.summarize(expected)}`,
    (state) =>
      Effect.gen(function* () {
        const sweep = state.ctx
          .run(
            Effect.flatMap(ManagedEndpointReaper.ManagedEndpointReaper, (reaper) => reaper.sweep),
          )
          .pipe(Effect.orDie);
        const slow = state.ctx.cloudflare.slowTunnelOp;
        let result: ManagedEndpointReaper.ManagedEndpointSweepResult;
        if (slow === undefined) {
          result = yield* sweep;
        } else {
          let done = false;
          const fiber = yield* Effect.forkChild(
            sweep.pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  done = true;
                  Queue.offerUnsafe(slow.changes, undefined);
                }),
              ),
            ),
          );
          const limitMs =
            options?.within === undefined
              ? Number.POSITIVE_INFINITY
              : Duration.toMillis(Duration.fromInputUnsafe(options.within));
          let elapsedMs = 0;
          while (true) {
            while (!done && (slow.inFlight === 0 || slow.inFlight !== slow.waiting)) {
              yield* Queue.take(slow.changes);
            }
            if (done || elapsedMs >= limitMs) break;
            const step = yield* TestClock.testClockWith((clock) =>
              Effect.sync(() => {
                const now = clock.currentTimeMillisUnsafe();
                return Math.max(0, (clock.stateUnsafe().sleeps[0]?.[0] ?? now) - now);
              }),
            );
            yield* TestClock.adjust(step);
            elapsedMs += step;
          }
          if (!done) {
            yield* Fiber.interrupt(fiber);
            return yield* Runner.failStep({
              label: "reaper sweep",
              message: `sweep was still waiting on Cloudflare after ${elapsedMs / 1000}s`,
            });
          }
          result = yield* Fiber.join(fiber);
        }
        const released = yield* state.ctx.drainTunnelReleaseQueue().pipe(Effect.orDie);
        state.lastSweep = { ...result, ...released };
        if (expected !== undefined && !Match.partial(expected, state.lastSweep)) {
          return yield* Runner.failStep({
            label: "reaper sweep",
            message: "reaper sweep result did not match",
            expected: Match.summarize(expected),
            actual: Match.summarize(state.lastSweep),
          });
        }
      }),
  );

export const drainApns = (): Runner.StoryStep =>
  step("drain", "APNs delivery queue", (state) =>
    Effect.gen(function* () {
      const { batch } = yield* state.ctx.drainApnsQueue().pipe(Effect.orDie);
      state.lastApnsBatch = batch;
    }),
  );

export const drainFcm = (expected?: {
  readonly processed?: number;
  readonly acked?: number;
  readonly retried?: number;
}): Runner.StoryStep =>
  step(
    "drain",
    expected === undefined ? "FCM delivery queue" : `FCM queue → ${Match.summarize(expected)}`,
    (state) =>
      Effect.gen(function* () {
        const result = yield* state.ctx.drainFcmQueue().pipe(Effect.orDie);
        if (expected !== undefined && !Match.partial(expected, result)) {
          return yield* Runner.failStep({
            label: "FCM drain",
            message: "FCM queue drain result did not match",
            expected: Match.summarize(expected),
            actual: Match.summarize(result),
          });
        }
      }),
  );

export const expectStep = <E = never>(
  label: string,
  check: (state: Runner.StoryState) => void | Effect.Effect<void, E>,
): Runner.StoryStep =>
  step("expect", label, (state) =>
    Effect.gen(function* () {
      const out = check(state);
      if (Effect.isEffect(out)) {
        yield* out.pipe(
          Effect.mapError((error) =>
            Runner.failStep({ message: error instanceof Error ? error.message : String(error) }),
          ),
        );
      }
    }),
  );

export const doStep = <E = never>(
  label: string,
  action: (state: Runner.StoryState) => void | Effect.Effect<void, E>,
): Runner.StoryStep =>
  step("do", label, (state) =>
    Effect.gen(function* () {
      const out = action(state);
      if (Effect.isEffect(out)) {
        yield* out.pipe(
          Effect.mapError((error) =>
            Runner.failStep({ message: error instanceof Error ? error.message : String(error) }),
          ),
        );
      }
    }),
  );

// ── DPoP handle ─────────────────────────────────────────────────────────────────────────────

export const Dpop = {
  ref: (name: string): Runner.DpopRef => ({ _tag: "DpopRef", name }),
};

// ── User actor ──────────────────────────────────────────────────────────────────────────────

export const User = {
  ref: (
    userId: string,
    options?: {
      readonly email?: string | null;
      readonly verifiedEmails?: ReadonlyArray<string>;
      readonly sessionToken?: string;
      readonly oauthToken?: string;
    },
  ): Runner.UserRef => ({
    _tag: "UserRef",
    userId,
    ...options,
  }),

  exists: (user: Runner.UserRef): Runner.StoryStep =>
    step("user", `create ${user.userId}`, (state) =>
      Effect.sync(() => {
        state.ensureUser(user);
      }),
    ),

  listEnvironments: (
    user: Runner.UserRef,
    options?: {
      readonly auth?: "session" | "oauth" | "none" | "invalid";
      readonly version?: 1 | 2;
    },
  ): Runner.StoryStep => {
    const auth = options?.auth ?? "session";
    return step("user", `${user.userId} lists environments (${auth})`, (state) =>
      Effect.gen(function* () {
        const headers: Record<string, string> = {};
        if (auth === "session") {
          headers.authorization = `Bearer ${state.ensureUser(user).sessionToken}`;
        } else if (auth === "oauth") {
          headers.authorization = `Bearer ${state.ensureUser(user).oauthToken}`;
        } else if (auth === "invalid") {
          headers.authorization = "Bearer not-a-valid-token";
        }
        yield* state.http("GET", `/v${options?.version ?? 1}/environments`, { headers });
      }),
    );
  },

  startLink: (
    user: Runner.UserRef,
    options?: {
      readonly notificationsEnabled?: boolean;
      readonly liveActivitiesEnabled?: boolean;
      readonly managedTunnelsEnabled?: boolean;
      readonly directAccessEnabled?: boolean;
    },
  ): Runner.StoryStep =>
    step("user", `${user.userId} requests link challenge`, (state) =>
      Effect.gen(function* () {
        const identity = state.ensureUser(user);
        const res = yield* state.http("POST", "/v1/client/environment-link-challenges", {
          headers: {
            authorization: `Bearer ${identity.sessionToken}`,
            "content-type": "application/json",
          },
          body: encodeJson({
            notificationsEnabled: options?.notificationsEnabled ?? true,
            liveActivitiesEnabled: options?.liveActivitiesEnabled ?? true,
            managedTunnelsEnabled: options?.managedTunnelsEnabled ?? true,
          }),
        });
        if (res.status === 200) {
          state.lastChallenge = (res.body as { readonly challenge: string }).challenge;
        }
      }),
    ),

  completeLink: (
    user: Runner.UserRef,
    host: Runner.HostRef,
    options?: {
      readonly signer?: Runner.HostRef;
      readonly tamperEnvironmentId?: string;
      readonly hostClockOffsetSeconds?: number;
      readonly challenge?: string;
      readonly jti?: string;
      readonly notificationsEnabled?: boolean;
      readonly liveActivitiesEnabled?: boolean;
      readonly managedTunnelsEnabled?: boolean;
      readonly directAccessEnabled?: boolean;
      readonly origin?: RelayManagedEndpointOrigin;
      readonly endpoint?: {
        readonly httpBaseUrl: string;
        readonly wsBaseUrl: string;
        readonly providerKind: "manual" | "cloudflare_tunnel" | "t3_relay";
      };
      readonly registerResponder?: boolean;
      readonly renewOnly?: boolean;
    },
  ): Runner.StoryStep =>
    step("user", `${user.userId} completes link for ${host.id}`, (state) =>
      Effect.gen(function* () {
        const identity = state.ensureUser(user);
        const hostIdentity = state.ensureHost(host);
        const challenge = options?.challenge ?? state.lastChallenge;
        if (!challenge) {
          return yield* Runner.failStep({
            message: "no link challenge available; call User.startLink first",
          });
        }
        const now = (yield* state.nowSeconds) + (options?.hostClockOffsetSeconds ?? 0);
        let proof = yield* Crypto.signLinkProof({
          host: hostIdentity,
          ...(options?.signer ? { signer: state.ensureHost(options.signer) } : {}),
          challenge,
          nowSeconds: now,
          ...(options?.jti === undefined ? {} : { jti: options.jti }),
          label: host.label,
          ...(options?.notificationsEnabled === undefined
            ? {}
            : { notificationsEnabled: options.notificationsEnabled }),
          ...(options?.liveActivitiesEnabled === undefined
            ? {}
            : { liveActivitiesEnabled: options.liveActivitiesEnabled }),
          ...(options?.managedTunnelsEnabled === undefined
            ? {}
            : { managedTunnelsEnabled: options.managedTunnelsEnabled }),
          ...(options?.directAccessEnabled === undefined
            ? {}
            : { directAccessEnabled: options.directAccessEnabled }),
          ...(options?.origin === undefined ? {} : { origin: options.origin }),
          ...(options?.endpoint === undefined ? {} : { endpoint: options.endpoint }),
        });
        if (options?.tamperEnvironmentId !== undefined) {
          proof = Crypto.tamperJwtPayload(proof, { environmentId: options.tamperEnvironmentId });
        }
        state.lastLinkProof = proof;
        const res = yield* state.http("POST", "/v1/client/environment-links", {
          headers: {
            authorization: `Bearer ${identity.sessionToken}`,
            "content-type": "application/json",
          },
          body: encodeJson({
            proof,
            notificationsEnabled: options?.notificationsEnabled ?? true,
            liveActivitiesEnabled: options?.liveActivitiesEnabled ?? true,
            managedTunnelsEnabled: options?.managedTunnelsEnabled ?? true,
            ...(options?.directAccessEnabled === undefined
              ? {}
              : { directAccessEnabled: options.directAccessEnabled }),
            ...(options?.renewOnly === undefined ? {} : { renewOnly: options.renewOnly }),
          }),
        });
        if (res.status === 200) {
          yield* state.recordLinkResponse(user, host, res, options?.registerResponder ?? true);
        }
      }),
    ),

  link: (
    user: Runner.UserRef,
    host: Runner.HostRef,
    options?: {
      readonly notificationsEnabled?: boolean;
      readonly liveActivitiesEnabled?: boolean;
      readonly managedTunnelsEnabled?: boolean;
      readonly directAccessEnabled?: boolean;
      readonly origin?: RelayManagedEndpointOrigin;
      readonly endpoint?: {
        readonly httpBaseUrl: string;
        readonly wsBaseUrl: string;
        readonly providerKind: "manual" | "cloudflare_tunnel" | "t3_relay";
      };
      readonly registerResponder?: boolean;
    },
  ): ReadonlyArray<Runner.StoryStep> => [
    User.startLink(user, options),
    ok(),
    User.completeLink(user, host, options),
    ok(),
  ],

  unlink: (
    user: Runner.UserRef,
    host: Runner.HostRef,
    options?: { readonly linkedAt: () => string },
  ): Runner.StoryStep =>
    step("user", `${user.userId} unlinks ${host.id}`, (state) =>
      Effect.gen(function* () {
        const identity = state.ensureUser(user);
        const query = options ? `?linkedAt=${encodeURIComponent(options.linkedAt())}` : "";
        yield* state.http("DELETE", `/v1/client/environment-links/${host.id}${query}`, {
          headers: { authorization: `Bearer ${identity.sessionToken}` },
        });
      }),
    ),

  releaseTunnel: (user: Runner.UserRef, host: Runner.HostRef): Runner.StoryStep =>
    step("user", `${user.userId} releases tunnel for ${host.id}`, (state) =>
      Effect.gen(function* () {
        const identity = state.ensureUser(user);
        yield* state.http("DELETE", `/v1/client/environment-links/${host.id}/tunnel`, {
          headers: { authorization: `Bearer ${identity.sessionToken}` },
        });
      }),
    ),

  turnOffTunnel: (user: Runner.UserRef, host: Runner.HostRef): Runner.StoryStep =>
    step("user", `${user.userId} turns off the tunnel of ${host.id}`, (state) =>
      state
        .http("POST", `/v1/client/environment-links/${host.id}/tunnel/off`, {
          headers: { authorization: `Bearer ${state.ensureUser(user).sessionToken}` },
        })
        .pipe(Effect.asVoid),
    ),

  /** Lets `to` take over the tunnel of `from`. Later handover steps use the token this returns. */
  handOverTunnel: (
    user: Runner.UserRef,
    from: Runner.HostRef,
    to: Runner.HostRef,
  ): Runner.StoryStep =>
    step("user", `${user.userId} lets ${to.id} take over the tunnel of ${from.id}`, (state) =>
      state
        .http("POST", `/v1/client/environment-links/${from.id}/tunnel/handover`, {
          headers: {
            authorization: `Bearer ${state.ensureUser(user).sessionToken}`,
            "content-type": "application/json",
          },
          body: encodeJson({ to: to.id }),
        })
        .pipe(
          Effect.map(({ body }) => {
            state.lastHandover = (body as { readonly handover?: string }).handover;
          }),
        ),
    ),

  /** Gets a grant, has the host (or `answeredBy`) sign the answer, and asks the relay to check it. */
  connectDirectly: (
    user: Runner.UserRef,
    host: Runner.HostRef,
    options?: { readonly dpop?: Runner.DpopRef; readonly answeredBy?: Runner.HostRef },
  ): Runner.StoryStep =>
    step("user", `${user.userId} signs in to ${host.id} without its tunnel`, (state) =>
      Effect.gen(function* () {
        const dpopRef = options?.dpop ?? DEFAULT_DPOP;
        const thumbprint = state.ensureDpop(dpopRef).key.thumbprint;
        const path = `/v1/environments/${host.id}/connect-grant`;
        const granted = yield* state.dpopHttp(user, dpopRef, "POST", path, {
          body: { clientProofKeyThumbprint: thumbprint },
        });
        if (granted.status !== 200) return;
        const { grant } = granted.body as { readonly grant: string };
        const claims = Crypto.decodeBase64UrlJson(grant.split(".")[1] ?? "") as {
          readonly nonce: string;
        };
        const answer = yield* Crypto.signMintResponse({
          host: state.ensureHost(host),
          ...(options?.answeredBy ? { signer: state.ensureHost(options.answeredBy) } : {}),
          nowSeconds: yield* state.nowSeconds,
          clientProofKeyThumbprint: thumbprint,
          requestNonce: claims.nonce,
        });
        yield* state.dpopHttp(user, dpopRef, "POST", `${path}/verify`, {
          body: { grant, ...answer },
        });
      }),
    ),

  exchangeDpop: (
    user: Runner.UserRef,
    options?: {
      readonly dpop?: Runner.DpopRef;
      readonly clientId?: RelayPublicClientId;
      readonly scope?: string;
      readonly jti?: string;
      readonly replayLast?: boolean;
    },
  ): Runner.StoryStep =>
    step(
      "user",
      `${user.userId} exchanges DPoP token${options?.replayLast ? " (replay)" : ""}`,
      (state) =>
        Effect.gen(function* () {
          const identity = state.ensureUser(user);
          const session = state.ensureDpop(options?.dpop ?? DEFAULT_DPOP);
          const clientId = options?.clientId ?? RelayMobileClientId;
          const scope =
            options?.scope ??
            `${RelayEnvironmentConnectScope} ${RelayEnvironmentStatusScope} ${RelayMobileRegistrationScope}`;
          let proof: string;
          if (options?.replayLast && session.lastExchangeProof) {
            proof = session.lastExchangeProof;
          } else {
            const iat = yield* state.nowSeconds;
            proof = session.key.signProof({
              method: "POST",
              url: `${Crypto.TEST_RELAY_ISSUER}/v1/client/dpop-token`,
              iat,
              ...(options?.jti === undefined ? {} : { jti: options.jti }),
            });
            session.lastExchangeProof = proof;
          }
          const form = new URLSearchParams({
            grant_type: RelayDpopTokenExchangeGrantType,
            subject_token: identity.sessionToken,
            subject_token_type: RelayJwtSubjectTokenType,
            requested_token_type: RelayAccessTokenType,
            resource: Crypto.TEST_RELAY_ISSUER,
            scope,
            client_id: clientId,
          });
          const res = yield* state.http("POST", "/v1/client/dpop-token", {
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              dpop: proof,
            },
            body: form.toString(),
          });
          if (res.status === 200) {
            session.accessTokens.set(
              user.userId,
              (res.body as { readonly access_token: string }).access_token,
            );
          }
        }),
    ),

  checkStatus: (
    user: Runner.UserRef,
    host: Runner.HostRef,
    options?: {
      readonly dpop?: Runner.DpopRef;
      readonly missingAth?: boolean;
      readonly iatOffsetSeconds?: number;
      readonly jti?: string;
      readonly replayLast?: boolean;
    },
  ): Runner.StoryStep =>
    step("user", `${user.userId} checks status of ${host.id}`, (state) =>
      state
        .dpopHttp(
          user,
          options?.dpop ?? DEFAULT_DPOP,
          "POST",
          `/v1/environments/${host.id}/status`,
          options,
        )
        .pipe(Effect.asVoid),
    ),

  connect: (
    user: Runner.UserRef,
    host: Runner.HostRef,
    options?: {
      readonly dpop?: Runner.DpopRef;
      readonly jti?: string;
      readonly replayLast?: boolean;
    },
  ): Runner.StoryStep =>
    step("user", `${user.userId} connects to ${host.id}`, (state) =>
      Effect.gen(function* () {
        const dpopRef = options?.dpop ?? DEFAULT_DPOP;
        const session = state.ensureDpop(dpopRef);
        yield* state.dpopHttp(user, dpopRef, "POST", `/v1/environments/${host.id}/connect`, {
          ...options,
          body: { clientProofKeyThumbprint: session.key.thumbprint },
        });
      }),
    ),

  registerDevice: (
    user: Runner.UserRef,
    device: Runner.DeviceRef,
    options?: { readonly dpop?: Runner.DpopRef },
  ): Runner.StoryStep =>
    step("user", `${user.userId} registers ${device.platform} device ${device.deviceId}`, (state) =>
      state
        .dpopHttp(user, options?.dpop ?? DEFAULT_DPOP, "POST", "/v1/mobile/devices", {
          body: {
            deviceId: device.deviceId,
            label: device.label,
            platform: device.platform,
            ...(device.iosMajorVersion === undefined
              ? {}
              : { iosMajorVersion: device.iosMajorVersion }),
            ...(device.androidApiLevel === undefined
              ? {}
              : { androidApiLevel: device.androidApiLevel }),
            ...(device.appVersion === undefined ? {} : { appVersion: device.appVersion }),
            ...(device.bundleId === undefined ? {} : { bundleId: device.bundleId }),
            ...(device.apsEnvironment === undefined
              ? {}
              : { apsEnvironment: device.apsEnvironment }),
            ...(device.pushToken === undefined ? {} : { pushToken: device.pushToken }),
            ...(device.pushToStartToken === undefined
              ? {}
              : { pushToStartToken: device.pushToStartToken }),
            preferences: device.preferences,
          },
        })
        .pipe(Effect.asVoid),
    ),

  registerLiveActivity: (
    user: Runner.UserRef,
    deviceOrId: Runner.DeviceRef | string,
    activityPushToken: string,
    options?: { readonly dpop?: Runner.DpopRef },
  ): Runner.StoryStep => {
    const deviceId = typeof deviceOrId === "string" ? deviceOrId : deviceOrId.deviceId;
    return step("user", `${user.userId} registers Live Activity for ${deviceId}`, (state) =>
      state
        .dpopHttp(user, options?.dpop ?? DEFAULT_DPOP, "POST", "/v1/mobile/live-activities", {
          body: { deviceId, activityPushToken },
        })
        .pipe(Effect.asVoid),
    );
  },

  listDevices: (user: Runner.UserRef, version: "v1" | "v2" = "v2"): Runner.StoryStep =>
    step("user", `${user.userId} lists devices (${version})`, (state) =>
      Effect.gen(function* () {
        const identity = state.ensureUser(user);
        yield* state.http("GET", `/${version}/client/devices`, {
          headers: { authorization: `Bearer ${identity.sessionToken}` },
        });
      }),
    ),

  listHostRequests: (user: Runner.UserRef): Runner.StoryStep =>
    step("user", `${user.userId} lists host requests`, (state) =>
      Effect.gen(function* () {
        const identity = state.ensureUser(user);
        yield* state.http("GET", "/v1/client/host-requests", {
          headers: { authorization: `Bearer ${identity.sessionToken}` },
        });
      }),
    ),

  approveHostRequest: (
    user: Runner.UserRef,
    host: Runner.HostRef,
    options?: { readonly thumbprintFrom?: Runner.HostRef },
  ): Runner.StoryStep =>
    step("user", `${user.userId} approves enrollment for ${host.id}`, (state) =>
      Effect.gen(function* () {
        const identity = state.ensureUser(user);
        const enrollment = state.getEnrollment(host);
        const keyHost = state.ensureHost(options?.thumbprintFrom ?? host);
        yield* state.http("POST", `/v1/client/host-requests/${enrollment.requestId}/approve`, {
          headers: {
            authorization: `Bearer ${identity.sessionToken}`,
            "content-type": "application/json",
          },
          body: encodeJson({
            hostKeyThumbprint: hostKeyThumbprint(keyHost.publicKeyPem)!,
          }),
        });
      }),
    ),

  approveHostRequestConcurrently: (
    user: Runner.UserRef,
    host: Runner.HostRef,
    count = 2,
  ): Runner.StoryStep =>
    step("user", `${user.userId} races ${count} approvals for ${host.id}`, (state) =>
      Effect.gen(function* () {
        const identity = state.ensureUser(user);
        const enrollment = state.getEnrollment(host);
        const keyHost = state.ensureHost(host);
        const thumbprint = hostKeyThumbprint(keyHost.publicKeyPem)!;
        const results = yield* Effect.forEach(
          Array.from({ length: count }),
          () =>
            state.http("POST", `/v1/client/host-requests/${enrollment.requestId}/approve`, {
              headers: {
                authorization: `Bearer ${identity.sessionToken}`,
                "content-type": "application/json",
              },
              body: encodeJson({ hostKeyThumbprint: thumbprint }),
            }),
          { concurrency: "unbounded" },
        );
        state.lastConcurrentStatuses = results.map((r) => r.status).toSorted((a, b) => a - b);
      }),
    ),

  rejectHostRequest: (user: Runner.UserRef, host: Runner.HostRef): Runner.StoryStep =>
    step("user", `${user.userId} rejects enrollment for ${host.id}`, (state) =>
      Effect.gen(function* () {
        const identity = state.ensureUser(user);
        const enrollment = state.getEnrollment(host);
        yield* state.http("POST", `/v1/client/host-requests/${enrollment.requestId}/reject`, {
          headers: { authorization: `Bearer ${identity.sessionToken}` },
        });
      }),
    ),

  createT3ChatLinkUrl: (user: Runner.UserRef): Runner.StoryStep =>
    step("user", `${user.userId} creates T3 Chat link URL`, (state) =>
      Effect.gen(function* () {
        const identity = state.ensureUser(user);
        yield* state.http("POST", "/v1/client/t3chat-link-requests", {
          headers: { authorization: `Bearer ${identity.sessionToken}` },
        });
      }),
    ),

  getT3ChatLink: (user: Runner.UserRef): Runner.StoryStep =>
    step("user", `${user.userId} reads T3 Chat link`, (state) =>
      Effect.gen(function* () {
        const identity = state.ensureUser(user);
        yield* state.http("GET", "/v1/client/t3chat-link", {
          headers: { authorization: `Bearer ${identity.sessionToken}` },
        });
      }),
    ),

  unlinkT3Chat: (user: Runner.UserRef): Runner.StoryStep =>
    step("user", `${user.userId} unlinks T3 Chat`, (state) =>
      Effect.gen(function* () {
        const identity = state.ensureUser(user);
        yield* state.http("DELETE", "/v1/client/t3chat-link", {
          headers: { authorization: `Bearer ${identity.sessionToken}` },
        });
      }),
    ),
};

// ── Host actor ──────────────────────────────────────────────────────────────────────────────

export const Host = {
  ref: (id: string, options?: { readonly label?: string }): Runner.HostRef => ({
    _tag: "HostRef",
    id: EnvironmentId.make(id),
    label: options?.label ?? id,
  }),

  impostorOf: (host: Runner.HostRef): Runner.HostRef => ({
    _tag: "HostRef",
    id: host.id,
    label: `${host.label} (impostor)`,
    impostorOf: host,
  }),

  respondWith: (
    host: Runner.HostRef,
    options:
      | { readonly offline: true }
      | (Omit<Boundaries.HostResponderOptions, "signWithHost"> & {
          readonly signWithHost?: Runner.HostRef;
        }),
  ): Runner.StoryStep =>
    step("host", `configure responder for ${host.id}`, (state) =>
      Effect.sync(() => {
        const linked = state.getLinkedHost(host);
        if ("offline" in options && options.offline) {
          state.ctx.http.hostResponders.delete(linked.hostname);
          return;
        }
        const hostIdentity = state.ensureHost(host);
        const { signWithHost, ...rest } = options as Omit<
          Boundaries.HostResponderOptions,
          "signWithHost"
        > & {
          readonly signWithHost?: Runner.HostRef;
        };
        state.ctx.http.registerHost(linked.hostname, hostIdentity, {
          ...rest,
          ...(signWithHost ? { signWithHost: state.ensureHost(signWithHost) } : {}),
        });
      }),
    ),

  setPreferences: (
    host: Runner.HostRef,
    prefs: { readonly holdWebhooksWhileOffline: boolean },
  ): Runner.StoryStep =>
    step(
      "host",
      `${host.id} sets holdWebhooksWhileOffline=${String(prefs.holdWebhooksWhileOffline)}`,
      (state) =>
        Effect.gen(function* () {
          const linked = state.getLinkedHost(host);
          yield* state.http("POST", `/v1/environments/${host.id}/link-preferences`, {
            headers: {
              authorization: `Bearer ${linked.environmentCredential}`,
              "content-type": "application/json",
            },
            body: encodeJson(prefs),
          });
        }),
    ),

  wakeHooks: (host: Runner.HostRef): Runner.StoryStep =>
    step("host", `${host.id} wakes held webhook inbox`, (state) =>
      Effect.gen(function* () {
        const linked = state.getLinkedHost(host);
        yield* state.http("POST", `/v1/environments/${host.id}/hooks/wake`, {
          headers: { authorization: `Bearer ${linked.environmentCredential}` },
        });
      }),
    ),

  registerRecovery: (
    host: Runner.HostRef,
    options?: {
      readonly cloudUser?: Runner.UserRef;
      readonly origin?: RelayManagedEndpointOrigin;
      readonly proofOrigin?: RelayManagedEndpointOrigin;
      readonly tunnelId?: string;
    },
  ): Runner.StoryStep =>
    step("host", `${host.id} registers tunnel recovery`, (state) =>
      Effect.gen(function* () {
        const hostIdentity = state.ensureHost(host);
        const linked = state.getLinkedHost(host);
        const cloudUserId = (options?.cloudUser ?? linked.owner).userId;
        const tunnelId = options?.tunnelId ?? linked.tunnelId!;
        const origin = options?.origin ?? { localHttpHost: "127.0.0.1", localHttpPort: 3773 };
        const proofOrigin = options?.proofOrigin ?? origin;
        const now = yield* state.nowSeconds;
        const proof = yield* Crypto.signRecoveryProof({
          host: hostIdentity,
          cloudUserId,
          nowSeconds: now,
          action: "register",
          tunnelId,
          origin: proofOrigin,
        });
        yield* state.http("POST", `/v1/environments/${host.id}/tunnel/recovery`, {
          headers: {
            authorization: `Bearer ${linked.environmentCredential}`,
            "content-type": "application/json",
          },
          body: encodeJson({ cloudUserId, tunnelId, origin, proof }),
        });
      }),
    ),

  recoverTunnel: (
    host: Runner.HostRef,
    options?: {
      readonly cloudUser?: Runner.UserRef;
      readonly origin?: RelayManagedEndpointOrigin;
      readonly dnsMissing?: boolean;
    },
  ): Runner.StoryStep =>
    step("host", `${host.id} recovers managed tunnel`, (state) =>
      Effect.gen(function* () {
        const hostIdentity = state.ensureHost(host);
        const linked = state.getLinkedHost(host);
        const cloudUserId = (options?.cloudUser ?? linked.owner).userId;
        const origin = options?.origin ?? { localHttpHost: "127.0.0.1", localHttpPort: 3773 };
        const now = yield* state.nowSeconds;
        const proof = yield* Crypto.signRecoveryProof({
          host: hostIdentity,
          cloudUserId,
          nowSeconds: now,
          action: "recover",
          origin,
          ...(options?.dnsMissing === undefined ? {} : { dnsMissing: options.dnsMissing }),
        });
        const res = yield* state.http("POST", `/v1/environments/${host.id}/tunnel`, {
          headers: {
            authorization: `Bearer ${linked.environmentCredential}`,
            "content-type": "application/json",
          },
          body: encodeJson({ cloudUserId, origin, proof }),
        });
        if (res.status === 200) {
          const body = res.body as {
            readonly endpointRuntime?: { readonly tunnelId?: string; readonly tunnelName?: string };
          };
          if (body.endpointRuntime?.tunnelId) {
            state.setLinkedHost(host, {
              ...linked,
              tunnelId: body.endpointRuntime.tunnelId,
              tunnelName: body.endpointRuntime.tunnelName ?? linked.tunnelName,
            });
          }
        }
      }),
    ),

  setTunnel: (
    host: Runner.HostRef,
    enabled: boolean,
    options?: { readonly handover?: boolean; readonly cloudUser?: Runner.UserRef },
  ): Runner.StoryStep =>
    step("host", `${host.id} turns its tunnel ${enabled ? "on" : "off"}`, (state) =>
      Effect.gen(function* () {
        const linked = state.getLinkedHost(host);
        const cloudUserId = (options?.cloudUser ?? linked.owner).userId;
        const origin = { localHttpHost: "127.0.0.1", localHttpPort: 3773 };
        const proof = yield* Crypto.signRecoveryProof({
          host: state.ensureHost(host),
          cloudUserId,
          nowSeconds: yield* state.nowSeconds,
          action: "recover",
          origin,
        });
        yield* state.http("PUT", `/v1/environments/${host.id}/tunnel`, {
          headers: {
            authorization: `Bearer ${linked.environmentCredential}`,
            "content-type": "application/json",
          },
          body: encodeJson({
            cloudUserId,
            enabled,
            origin,
            proof,
            handover: options?.handover ? state.lastHandover : undefined,
          }),
        });
      }),
    ),

  completeHandover: (host: Runner.HostRef): Runner.StoryStep =>
    step("host", `${host.id} has its tunnel connected and completes the handover`, (state) =>
      state
        .http("POST", `/v1/environments/${host.id}/tunnel/handover`, {
          headers: {
            authorization: `Bearer ${state.getLinkedHost(host).environmentCredential}`,
            "content-type": "application/json",
          },
          body: encodeJson({ handover: state.lastHandover }),
        })
        .pipe(Effect.asVoid),
    ),

  publishRoutes: (
    host: Runner.HostRef,
    routes: ReadonlyArray<{ readonly kind: string; readonly httpBaseUrl: string }>,
  ): Runner.StoryStep =>
    step("host", `${host.id} publishes ${routes.length} routes`, (state) =>
      state
        .http("PUT", `/v1/environments/${host.id}/routes`, {
          headers: {
            authorization: `Bearer ${state.getLinkedHost(host).environmentCredential}`,
            "content-type": "application/json",
          },
          body: encodeJson({ routes }),
        })
        .pipe(Effect.asVoid),
    ),

  publishActivity: (
    host: Runner.HostRef,
    threadId: string,
    options?: Partial<RelayAgentActivityState> & {
      readonly overrideBodyState?: RelayAgentActivityState;
      readonly jti?: string;
      /** Publishes `null`, which removes the thread. */
      readonly removed?: boolean;
      /** How far the host's clock is from the relay's when it signs. */
      readonly clockOffsetSeconds?: number;
      /** Keeps this request under a name for `replayActivity`. */
      readonly captureAs?: string;
    },
  ): Runner.StoryStep =>
    step(
      "host",
      `${host.id} publishes ${options?.removed ? "removed" : (options?.phase ?? "running")} activity on ${threadId}`,
      (state) =>
        Effect.gen(function* () {
          const hostIdentity = state.ensureHost(host);
          const linked = state.getLinkedHost(host);
          const nowMs = yield* Clock.currentTimeMillis;
          const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
          const {
            overrideBodyState,
            jti,
            removed,
            clockOffsetSeconds,
            captureAs,
            ...stateOverrides
          } = options ?? {};
          const activity = removed
            ? null
            : Crypto.makeActivityState(host.id, threadId, {
                updatedAt: nowIso,
                ...stateOverrides,
              });
          const proof = yield* Crypto.signActivityPublishProof({
            host: hostIdentity,
            threadId,
            state: activity,
            nowSeconds: Math.floor(nowMs / 1_000) + (clockOffsetSeconds ?? 0),
            ...(jti === undefined ? {} : { jti }),
          });
          const request = {
            url: `/v1/environments/${host.id}/threads/${encodeURIComponent(threadId)}/agent-activity`,
            headers: {
              authorization: `Bearer ${linked.environmentCredential}`,
              "content-type": "application/json",
            },
            body: encodeJson({ state: overrideBodyState ?? activity, proof }),
          };
          if (captureAs !== undefined) state.capturedPublishes.set(captureAs, request);
          yield* state.http("POST", request.url, request);
        }),
    ),

  /** Sends a request captured by `publishActivity` again, byte for byte. */
  replayActivity: (name: string): Runner.StoryStep =>
    step("host", `replays captured publish "${name}"`, (state) => {
      const request = state.capturedPublishes.get(name);
      return request === undefined
        ? Effect.die(new Error(`No captured publish "${name}"`))
        : state.http("POST", request.url, request).pipe(Effect.asVoid);
    }),

  requestEnrollment: (
    host: Runner.HostRef,
    options?: {
      readonly address?: string;
      readonly ip?: string;
      readonly hostName?: string;
      readonly rawProof?: string;
    },
  ): Runner.StoryStep =>
    step(
      "host",
      `${host.id} requests enrollment${options?.address ? ` (${options.address})` : ""}`,
      (state) =>
        Effect.gen(function* () {
          const hostIdentity = state.ensureHost(host);
          const now = yield* state.nowSeconds;
          const proof =
            options?.rawProof ??
            (yield* Crypto.signHostCreateProof({
              host: hostIdentity,
              nowSeconds: now,
              address: options?.address ?? "Owner@Example.Test",
              ...(options?.hostName !== undefined ? { hostName: options.hostName } : {}),
            }));
          const res = yield* state.http("POST", "/v1/host-requests", {
            headers: {
              "content-type": "application/json",
              ...(options?.ip ? { "cf-connecting-ip": options.ip } : {}),
            },
            body: encodeJson({ proof }),
          });
          if (res.status === 200) {
            const body = res.body as {
              readonly requestId: string;
              readonly challenge: string | null;
            };
            state.setEnrollment(host, { requestId: body.requestId, challenge: body.challenge });
          }
        }),
    ),

  pollEnrollment: (
    host: Runner.HostRef,
    options?: { readonly signer?: Runner.HostRef; readonly replayLast?: boolean },
  ): Runner.StoryStep =>
    step("host", `${host.id} polls enrollment${options?.replayLast ? " (replay)" : ""}`, (state) =>
      Effect.gen(function* () {
        const hostIdentity = state.ensureHost(host);
        const enrollment = state.getEnrollment(host);
        let proof: string;
        if (options?.replayLast && enrollment.lastPollProof) {
          proof = enrollment.lastPollProof;
        } else {
          const now = yield* state.nowSeconds;
          proof = yield* Crypto.signHostActionProof({
            host: hostIdentity,
            ...(options?.signer ? { signer: state.ensureHost(options.signer) } : {}),
            requestId: enrollment.requestId,
            action: "poll",
            nowSeconds: now,
          });
          if (!options?.signer) enrollment.lastPollProof = proof;
        }
        const res = yield* state.http("POST", `/v1/host-requests/${enrollment.requestId}/poll`, {
          headers: { "content-type": "application/json" },
          body: encodeJson({ proof }),
        });
        if (res.status === 200) {
          const challenge = (res.body as { readonly challenge: string | null }).challenge;
          if (challenge !== null) enrollment.challenge = challenge;
        }
      }),
    ),

  cancelEnrollment: (host: Runner.HostRef): Runner.StoryStep =>
    step("host", `${host.id} cancels enrollment`, (state) =>
      Effect.gen(function* () {
        const hostIdentity = state.ensureHost(host);
        const enrollment = state.getEnrollment(host);
        const now = yield* state.nowSeconds;
        const proof = yield* Crypto.signHostActionProof({
          host: hostIdentity,
          requestId: enrollment.requestId,
          action: "cancel",
          nowSeconds: now,
        });
        yield* state.http("POST", `/v1/host-requests/${enrollment.requestId}/cancel`, {
          headers: { "content-type": "application/json" },
          body: encodeJson({ proof }),
        });
      }),
    ),

  linkEnrollment: (
    host: Runner.HostRef,
    options?: { readonly signer?: Runner.HostRef; readonly challenge?: string },
  ): Runner.StoryStep =>
    step("host", `${host.id} links via enrollment`, (state) =>
      Effect.gen(function* () {
        const enrollment = state.getEnrollment(host);
        const challenge = options?.challenge ?? enrollment.challenge;
        if (!challenge) {
          return yield* Runner.failStep({
            message: "no enrollment challenge available; poll first",
          });
        }
        const hostIdentity = state.ensureHost(options?.signer ?? host);
        const now = yield* state.nowSeconds;
        const proof = yield* Crypto.signLinkProof({
          host: hostIdentity,
          challenge,
          nowSeconds: now,
        });
        yield* state.http("POST", `/v1/host-requests/${enrollment.requestId}/link`, {
          headers: { "content-type": "application/json" },
          body: encodeJson({ proof }),
        });
      }),
    ),
};

// ── Device handle ───────────────────────────────────────────────────────────────────────────

export const Device = {
  ios: (
    deviceId: string,
    options?: {
      readonly label?: string;
      readonly iosMajorVersion?: number;
      readonly appVersion?: string;
      readonly bundleId?: string;
      readonly apsEnvironment?: "sandbox" | "production";
      readonly pushToken?: string | null;
      readonly pushToStartToken?: string | null;
      readonly preferences?: Partial<Runner.DevicePreferences>;
    },
  ): Runner.DeviceRef => ({
    _tag: "DeviceRef",
    deviceId,
    label: options?.label ?? deviceId,
    platform: "ios",
    iosMajorVersion: options?.iosMajorVersion ?? 18,
    ...(options?.appVersion === undefined ? {} : { appVersion: options.appVersion }),
    ...(options?.bundleId === undefined ? {} : { bundleId: options.bundleId }),
    ...(options?.apsEnvironment === undefined ? {} : { apsEnvironment: options.apsEnvironment }),
    pushToken: options?.pushToken === undefined ? `apns-${deviceId}` : options.pushToken,
    ...(options?.pushToStartToken === undefined
      ? {}
      : { pushToStartToken: options.pushToStartToken }),
    preferences: { ...Runner.ALL_ENABLED_PREFERENCES, ...options?.preferences },
  }),

  android: (
    deviceId: string,
    options?: {
      readonly label?: string;
      readonly androidApiLevel?: number;
      readonly appVersion?: string;
      readonly pushToken?: string | null;
      readonly preferences?: Partial<Runner.DevicePreferences>;
    },
  ): Runner.DeviceRef => ({
    _tag: "DeviceRef",
    deviceId,
    label: options?.label ?? deviceId,
    platform: "android",
    androidApiLevel: options?.androidApiLevel ?? 35,
    appVersion: options?.appVersion ?? "2.4.0",
    pushToken: options?.pushToken === undefined ? `fcm-${deviceId}` : options.pushToken,
    preferences: { ...Runner.ALL_ENABLED_PREFERENCES, ...options?.preferences },
  }),
};

// ── Hook / Webhook / Telemetry actors ───────────────────────────────────────────────────────

export const Hook = {
  send: (
    host: Runner.HostRef | null,
    options: {
      readonly method?: string;
      readonly hookId?: string;
      readonly token?: string;
      readonly query?: string;
      readonly pathOverride?: string;
      readonly endpointKeyOverride?: string;
      readonly headers?: Record<string, string>;
      readonly body?: BodyInit | null;
    } = {},
  ): Runner.StoryStep =>
    step(
      "hook",
      `${(options.method ?? "POST").toUpperCase()} ${options.pathOverride ?? `${host?.id ?? options.endpointKeyOverride ?? "unknown"}/${options.hookId ?? "hook-1"}`}`,
      (state) =>
        Effect.gen(function* () {
          let path: string;
          if (options.pathOverride !== undefined) {
            const key = host ? state.getLinkedHost(host).endpointKey! : "";
            path = options.pathOverride.replace(":key", key);
          } else {
            const endpointKey =
              options.endpointKeyOverride ?? state.getLinkedHost(host!).endpointKey!;
            const hookId = options.hookId ?? "hook-1";
            const token = options.token ?? "tok";
            const query = options.query ? `?${options.query.replace(/^\?/, "")}` : "";
            path = `/v1/hooks/${endpointKey}/${hookId}/${token}${query}`;
          }
          yield* state.http(options.method ?? "POST", path, {
            ...(options.headers ? { headers: options.headers } : {}),
            ...(options.body !== undefined ? { body: options.body } : {}),
          });
        }),
    ),

  drainInbox: (host: Runner.HostRef): Runner.StoryStep =>
    step("hook", `drain held inbox for ${host.id}`, (state) =>
      Effect.gen(function* () {
        const key = state.getLinkedHost(host).endpointKey!;
        yield* state.ctx.drainHookInbox(key);
      }),
    ),
};

export const Webhook = {
  clerk: (
    payload: Record<string, unknown>,
    options?: { readonly invalidSignature?: boolean },
  ): Runner.StoryStep =>
    step(
      "webhook",
      `clerk ${String(payload.type ?? "event")}${options?.invalidSignature ? " (bad sig)" : ""}`,
      (state) =>
        Effect.gen(function* () {
          const now = yield* state.nowSeconds;
          const signed = Crypto.signClerkWebhook(payload, now, options);
          yield* state.http("POST", "/v1/webhooks/clerk", {
            headers: signed.headers,
            body: signed.body,
          });
        }),
    ),
};

export const Telemetry = {
  send: (
    projectId: string,
    signal: "metrics" | "traces" | "logs",
    body: unknown,
    options?: { readonly ip?: string },
  ): Runner.StoryStep =>
    step("telemetry", `POST ${signal}`, (state) =>
      state
        .http("POST", `/v1/mobile/observe/${projectId}/v1/${signal}`, {
          headers: {
            "content-type": "application/json",
            "cf-connecting-ip": options?.ip ?? "203.0.113.7",
          },
          body: typeof body === "string" ? body : encodeJson(body),
        })
        .pipe(Effect.asVoid),
    ),
};

// ── External boundary controls ──────────────────────────────────────────────────────────────

export const Cloudflare = {
  pauseFor: (duration: Duration.Input): Runner.StoryStep =>
    step("cloudflare", `pause API for ${String(duration)}`, (state) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const ms = Duration.toMillis(Duration.fromInputUnsafe(duration));
        yield* state.ctx
          .run(
            Effect.flatMap(CloudflareApiPause.CloudflareApiPause, (pause) =>
              pause.pauseUntil(now + ms),
            ),
          )
          .pipe(Effect.orDie);
      }),
    ),

  setConnections: (host: Runner.HostRef, connections: number): Runner.StoryStep =>
    step("cloudflare", `${host.id} connections = ${connections}`, (state) =>
      Effect.sync(() => {
        const tunnelId = state.getLinkedHost(host).tunnelId!;
        state.ctx.cloudflare.tunnels.get(tunnelId)!.connections = connections;
      }),
    ),

  failTunnelOp: (
    op: string,
    options?: { readonly once?: boolean; readonly cause?: unknown },
  ): Runner.StoryStep =>
    step("cloudflare", `fail ${op}${options?.once ? " once" : ""}`, (state) =>
      Effect.sync(() => {
        let remaining = options?.once ? 1 : Number.POSITIVE_INFINITY;
        const operation = (
          op.replace("tunnel.", "") === "putConfiguration"
            ? "put-configuration"
            : op.replace("tunnel.", "")
        ) as ManagedEndpointProvider.ManagedEndpointTunnelClientError["operation"];
        state.ctx.cloudflare.onTunnelOp = (calledOp, target) => {
          if (calledOp === op && remaining > 0) {
            remaining--;
            return Effect.fail(
              new ManagedEndpointProvider.ManagedEndpointTunnelClientError({
                operation,
                ...(target === undefined ? {} : { tunnelId: target }),
                cause: options?.cause ?? new Error(`injected ${op} failure`),
              }),
            );
          }
          return undefined;
        };
      }),
    ),

  /** Makes every later call of `op` take `delay` of clock time, as Cloudflare does under load. */
  slowTunnelOp: (op: string, delay: Duration.Input): Runner.StoryStep =>
    step("cloudflare", `slow ${op} by ${String(delay)}`, (state) =>
      Effect.gen(function* () {
        state.ctx.cloudflare.slowTunnelOp = {
          op,
          delay,
          inFlight: 0,
          waiting: 0,
          changes: yield* Queue.unbounded<void>(),
        };
      }),
    ),

  clearFailures: (): Runner.StoryStep =>
    step("cloudflare", "clear injected failures", (state) =>
      Effect.sync(() => {
        state.ctx.cloudflare.onTunnelOp = undefined;
        state.ctx.cloudflare.onDnsOp = undefined;
      }),
    ),

  seedManagedTunnel: (spec: {
    readonly id: string;
    readonly suffix: string;
    readonly status: string;
    readonly timestamp: string | null;
    readonly recoveryEnabled: boolean;
    readonly nameOverride?: string;
    readonly userId?: string;
  }): Runner.StoryStep =>
    Cloudflare.seedManagedTunnels([spec], `seed tunnel ${spec.id} (${spec.status})`),

  seedManagedTunnels: (
    specs: ReadonlyArray<{
      readonly id: string;
      readonly suffix: string;
      readonly status: string;
      readonly timestamp: string | null;
      readonly recoveryEnabled: boolean;
      readonly nameOverride?: string;
      readonly userId?: string;
    }>,
    label?: string,
  ): Runner.StoryStep =>
    step("cloudflare", label ?? `seed ${specs.length} managed tunnels`, (state) =>
      Effect.gen(function* () {
        const prefix = `t3coderelay-managedendpoint-${Crypto.TEST_NAMESPACE}-`;
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const linkRows: Array<typeof RelaySchema.relayEnvironmentLinks.$inferInsert> = [];
        const allocationRows: Array<
          typeof RelaySchema.relayManagedEndpointAllocations.$inferInsert
        > = [];
        for (const spec of specs) {
          const name = spec.nameOverride ?? `${prefix}${spec.suffix}`;
          const hostname = `${Crypto.TEST_NAMESPACE}-${spec.suffix}.${Crypto.TEST_TUNNEL_DOMAIN}`;
          state.ctx.cloudflare.tunnels.set(spec.id, {
            id: spec.id,
            name,
            status: spec.status,
            createdAt: spec.timestamp ?? "2026-08-25T11:55:00.000Z",
            connsInactiveAt: spec.status === "down" ? spec.timestamp : null,
            deletedAt: null,
            connections: 0,
            token: `token-${spec.id}`,
            ingress: [],
          });
          const userId = spec.userId ?? "user_reaper";
          const environmentId = `env-${spec.id}`;
          const pubKey = `pub-${spec.id}`;
          linkRows.push({
            userId,
            environmentId,
            environmentPublicKey: pubKey,
            environmentLabel: `Reaper ${spec.id}`,
            endpointHttpBaseUrl: `https://${hostname}`,
            endpointWsBaseUrl: `wss://${hostname}`,
            endpointProviderKind: "cloudflare_tunnel",
            notificationsEnabled: true,
            liveActivitiesEnabled: true,
            managedTunnelsEnabled: true,
            holdWebhooksWhileOffline: false,
            revokedAt: null,
            createdAt: nowIso,
            updatedAt: nowIso,
          });
          allocationRows.push({
            userId,
            environmentId,
            hostname,
            tunnelId: spec.id,
            tunnelName: name,
            dnsRecordId: `dns-${spec.id}`,
            readyAt: nowIso,
            origin: { localHttpHost: "127.0.0.1", localHttpPort: 3773 },
            recoveryEnabledAt: spec.recoveryEnabled ? nowIso : null,
            recoveryEnvironmentPublicKey: spec.recoveryEnabled ? pubKey : null,
            tunnelReleasedAt: null,
            createdAt: nowIso,
            updatedAt: nowIso,
          });
        }
        if (linkRows.length > 0) {
          yield* Effect.promise(() =>
            state.ctx.db.insert(RelaySchema.relayEnvironmentLinks).values(linkRows),
          );
          yield* Effect.promise(() =>
            state.ctx.db.insert(RelaySchema.relayManagedEndpointAllocations).values(allocationRows),
          );
        }
      }),
    ),
};

export const External = {
  setT3ChatLink: (user: Runner.UserRef, link: RelayT3ChatLink | null): Runner.StoryStep =>
    step("external", `set T3 Chat link for ${user.userId}`, (state) =>
      Effect.sync(() => {
        state.ctx.http.t3ChatLinks.set(user.userId, link);
      }),
    ),

  setApnsResponder: (
    fn: Parameters<Runner.StoryState["ctx"]["http"]["setApnsResponder"]>[0],
  ): Runner.StoryStep =>
    step("external", fn ? "configure APNs responder" : "reset APNs responder", (state) =>
      Effect.sync(() => {
        state.ctx.http.setApnsResponder(fn);
      }),
    ),

  setSourceMap: (key: string, map: string): Runner.StoryStep =>
    step("external", `register source map ${key}`, (state) =>
      Effect.sync(() => {
        state.ctx.sourceMaps.set(key, map);
      }),
    ),

  failNextEmail: (message = "smtp transient"): Runner.StoryStep =>
    step("external", `fail next email (${message})`, (state) =>
      Effect.sync(() => {
        state.ctx.emails.failNext(new Error(message));
      }),
    ),

  setRateLimit: (
    limiter: keyof Runner.StoryState["ctx"]["rateLimits"],
    fn: (key: string) => boolean,
  ): Runner.StoryStep =>
    step("external", `configure rate limit ${limiter}`, (state) =>
      Effect.sync(() => {
        state.ctx.rateLimits[limiter] = fn;
      }),
    ),

  clearRecorded: (
    kind: "apns" | "fcm" | "axiom" | "spans" | "hookInboxCleared",
  ): Runner.StoryStep =>
    step("external", `clear recorded ${kind}`, (state) =>
      Effect.sync(() => {
        if (kind === "apns") state.ctx.http.apnsRequests.length = 0;
        else if (kind === "fcm") state.ctx.http.fcmRequests.length = 0;
        else if (kind === "axiom") state.ctx.http.axiomRequests.length = 0;
        else if (kind === "spans") state.ctx.spans.length = 0;
        else state.ctx.hookInbox.clearedEndpoints.length = 0;
      }),
    ),
};
