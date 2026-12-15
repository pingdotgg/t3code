import { EnvironmentId } from "@t3tools/contracts";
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
import * as TestClock from "effect/testing/TestClock";

import * as CloudflareApiPause from "../../src/environments/CloudflareApiPause.ts";
import * as ManagedEndpointProvider from "../../src/environments/ManagedEndpointProvider.ts";
import * as ManagedEndpointReaper from "../../src/environments/ManagedEndpointReaper.ts";
import {
  relayEnvironmentLinks,
  relayManagedEndpointAllocations,
} from "../../src/persistence/schema.ts";
import type { HostResponderOptions } from "./Boundaries.ts";
import {
  makeActivityState,
  signActivityPublishProof,
  signClerkWebhook,
  signHostActionProof,
  signHostCreateProof,
  signLinkProof,
  signRecoveryProof,
  tamperJwtPayload,
  TEST_NAMESPACE,
  TEST_RELAY_ISSUER,
  TEST_TUNNEL_DOMAIN,
} from "./Crypto.ts";
import { partial, summarize } from "./Match.ts";
import { StepFailed } from "./Report.ts";
import {
  ALL_ENABLED_PREFERENCES,
  type DevicePreferences,
  type DeviceRef,
  type DpopRef,
  failStep,
  type HostRef,
  type StoryResponse,
  type StoryState,
  type StoryStep,
  type UserRef,
} from "./Runner.ts";

const encodeJson = (value: unknown) => JSON.stringify(value);

const step = (
  kind: string,
  summary: string,
  run: (state: StoryState) => Effect.Effect<void, StepFailed>,
): StoryStep => ({ kind, summary, run });

const requireResponse = (state: StoryState): Effect.Effect<StoryResponse, StepFailed> =>
  state.lastResponse !== undefined
    ? Effect.succeed(state.lastResponse)
    : Effect.fail(failStep({ message: "no HTTP response recorded yet" }));

const DEFAULT_DPOP: DpopRef = { _tag: "DpopRef", name: "default" };

// ── Core Story assertions, clock, crons, queues ─────────────────────────────────────────────

export const ok = (bodyMatcher?: unknown): StoryStep => status(200, bodyMatcher);

export const status = (expectedStatus: number, bodyMatcher?: unknown): StoryStep =>
  step(
    "status",
    bodyMatcher === undefined ? `${expectedStatus}` : `${expectedStatus} ${summarize(bodyMatcher)}`,
    (state) =>
      Effect.gen(function* () {
        const res = yield* requireResponse(state);
        if (res.status !== expectedStatus) {
          return yield* failStep({
            label: "HTTP status",
            message: `expected HTTP ${expectedStatus}, got ${res.status}`,
            expected: String(expectedStatus),
            actual: String(res.status),
            detail: `body: ${summarize(res.body)}`,
          });
        }
        if (bodyMatcher !== undefined && !partial(bodyMatcher, res.body)) {
          return yield* failStep({
            label: "HTTP body",
            message: `HTTP ${res.status} body did not match`,
            expected: summarize(bodyMatcher),
            actual: summarize(res.body),
          });
        }
      }),
  );

export const header = (name: string, expected: string | RegExp | null): StoryStep =>
  step("header", `${name} = ${expected === null ? "absent" : summarize(expected)}`, (state) =>
    Effect.gen(function* () {
      const res = yield* requireResponse(state);
      const actual = res.headers.get(name);
      if (expected === null) {
        if (actual !== null) {
          return yield* failStep({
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
        return yield* failStep({
          label: `header ${name}`,
          message: `header '${name}' did not match`,
          expected: summarize(expected),
          actual: actual === null ? "absent" : encodeJson(actual),
        });
      }
    }),
  );

export const response = <E = never>(
  label: string,
  check: (res: StoryResponse, state: StoryState) => void | Effect.Effect<void, E>,
): StoryStep =>
  step("response", label, (state) =>
    Effect.gen(function* () {
      const res = yield* requireResponse(state);
      const result = check(res, state);
      if (Effect.isEffect(result)) {
        yield* result.pipe(
          Effect.mapError((error) =>
            failStep({ message: error instanceof Error ? error.message : String(error) }),
          ),
        );
      }
    }),
  );

export const advance = (by: Duration.Input): StoryStep =>
  step("advance", `+${typeof by === "string" ? by : String(by)}`, () => TestClock.adjust(by));

export const cron = (): StoryStep =>
  step("cron", "run scheduled cron jobs", (state) => state.ctx.runCron().pipe(Effect.orDie));

export const reap = (expected?: Record<string, unknown>): StoryStep =>
  step(
    "reap",
    expected === undefined ? "sweep managed tunnels" : `sweep → ${summarize(expected)}`,
    (state) =>
      Effect.gen(function* () {
        const result = yield* state.ctx
          .run(
            Effect.flatMap(ManagedEndpointReaper.ManagedEndpointReaper, (reaper) => reaper.sweep),
          )
          .pipe(Effect.orDie);
        state.lastSweep = result;
        if (expected !== undefined && !partial(expected, result)) {
          return yield* failStep({
            label: "reaper sweep",
            message: "reaper sweep result did not match",
            expected: summarize(expected),
            actual: summarize(result),
          });
        }
      }),
  );

export const drainApns = (): StoryStep =>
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
}): StoryStep =>
  step(
    "drain",
    expected === undefined ? "FCM delivery queue" : `FCM queue → ${summarize(expected)}`,
    (state) =>
      Effect.gen(function* () {
        const result = yield* state.ctx.drainFcmQueue().pipe(Effect.orDie);
        if (expected !== undefined && !partial(expected, result)) {
          return yield* failStep({
            label: "FCM drain",
            message: "FCM queue drain result did not match",
            expected: summarize(expected),
            actual: summarize(result),
          });
        }
      }),
  );

export const expectStep = <E = never>(
  label: string,
  check: (state: StoryState) => void | Effect.Effect<void, E>,
): StoryStep =>
  step("expect", label, (state) =>
    Effect.gen(function* () {
      const out = check(state);
      if (Effect.isEffect(out)) {
        yield* out.pipe(
          Effect.mapError((error) =>
            failStep({ message: error instanceof Error ? error.message : String(error) }),
          ),
        );
      }
    }),
  );

export const doStep = <E = never>(
  label: string,
  action: (state: StoryState) => void | Effect.Effect<void, E>,
): StoryStep =>
  step("do", label, (state) =>
    Effect.gen(function* () {
      const out = action(state);
      if (Effect.isEffect(out)) {
        yield* out.pipe(
          Effect.mapError((error) =>
            failStep({ message: error instanceof Error ? error.message : String(error) }),
          ),
        );
      }
    }),
  );

// ── DPoP handle ─────────────────────────────────────────────────────────────────────────────

export const Dpop = {
  ref: (name: string): DpopRef => ({ _tag: "DpopRef", name }),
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
  ): UserRef => ({
    _tag: "UserRef",
    userId,
    ...options,
  }),

  exists: (user: UserRef): StoryStep =>
    step("user", `create ${user.userId}`, (state) =>
      Effect.sync(() => {
        state.ensureUser(user);
      }),
    ),

  listEnvironments: (
    user: UserRef,
    options?: { readonly auth?: "session" | "oauth" | "none" | "invalid" },
  ): StoryStep => {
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
        yield* state.http("GET", "/v1/environments", { headers });
      }),
    );
  },

  startLink: (
    user: UserRef,
    options?: {
      readonly notificationsEnabled?: boolean;
      readonly liveActivitiesEnabled?: boolean;
      readonly managedTunnelsEnabled?: boolean;
    },
  ): StoryStep =>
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
    user: UserRef,
    host: HostRef,
    options?: {
      readonly signer?: HostRef;
      readonly tamperEnvironmentId?: string;
      readonly challenge?: string;
      readonly jti?: string;
      readonly notificationsEnabled?: boolean;
      readonly liveActivitiesEnabled?: boolean;
      readonly managedTunnelsEnabled?: boolean;
      readonly origin?: RelayManagedEndpointOrigin;
      readonly endpoint?: {
        readonly httpBaseUrl: string;
        readonly wsBaseUrl: string;
        readonly providerKind: "manual" | "cloudflare_tunnel" | "t3_relay";
      };
      readonly registerResponder?: boolean;
    },
  ): StoryStep =>
    step("user", `${user.userId} completes link for ${host.id}`, (state) =>
      Effect.gen(function* () {
        const identity = state.ensureUser(user);
        const hostIdentity = state.ensureHost(host);
        const challenge = options?.challenge ?? state.lastChallenge;
        if (!challenge) {
          return yield* failStep({
            message: "no link challenge available; call User.startLink first",
          });
        }
        const now = yield* state.nowSeconds;
        let proof = yield* signLinkProof({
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
          ...(options?.origin === undefined ? {} : { origin: options.origin }),
          ...(options?.endpoint === undefined ? {} : { endpoint: options.endpoint }),
        });
        if (options?.tamperEnvironmentId !== undefined) {
          proof = tamperJwtPayload(proof, { environmentId: options.tamperEnvironmentId });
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
          }),
        });
        if (res.status === 200) {
          yield* state.recordLinkResponse(user, host, res, options?.registerResponder ?? true);
        }
      }),
    ),

  link: (
    user: UserRef,
    host: HostRef,
    options?: {
      readonly notificationsEnabled?: boolean;
      readonly liveActivitiesEnabled?: boolean;
      readonly managedTunnelsEnabled?: boolean;
      readonly origin?: RelayManagedEndpointOrigin;
      readonly endpoint?: {
        readonly httpBaseUrl: string;
        readonly wsBaseUrl: string;
        readonly providerKind: "manual" | "cloudflare_tunnel" | "t3_relay";
      };
      readonly registerResponder?: boolean;
    },
  ): ReadonlyArray<StoryStep> => [
    User.startLink(user, options),
    ok(),
    User.completeLink(user, host, options),
    ok(),
  ],

  unlink: (user: UserRef, host: HostRef): StoryStep =>
    step("user", `${user.userId} unlinks ${host.id}`, (state) =>
      Effect.gen(function* () {
        const identity = state.ensureUser(user);
        yield* state.http("DELETE", `/v1/client/environment-links/${host.id}`, {
          headers: { authorization: `Bearer ${identity.sessionToken}` },
        });
      }),
    ),

  releaseTunnel: (user: UserRef, host: HostRef): StoryStep =>
    step("user", `${user.userId} releases tunnel for ${host.id}`, (state) =>
      Effect.gen(function* () {
        const identity = state.ensureUser(user);
        yield* state.http("DELETE", `/v1/client/environment-links/${host.id}/tunnel`, {
          headers: { authorization: `Bearer ${identity.sessionToken}` },
        });
      }),
    ),

  exchangeDpop: (
    user: UserRef,
    options?: {
      readonly dpop?: DpopRef;
      readonly clientId?: RelayPublicClientId;
      readonly scope?: string;
      readonly jti?: string;
      readonly replayLast?: boolean;
    },
  ): StoryStep =>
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
              url: `${TEST_RELAY_ISSUER}/v1/client/dpop-token`,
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
            resource: TEST_RELAY_ISSUER,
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
            session.accessToken = (res.body as { readonly access_token: string }).access_token;
          }
        }),
    ),

  checkStatus: (
    user: UserRef,
    host: HostRef,
    options?: {
      readonly dpop?: DpopRef;
      readonly missingAth?: boolean;
      readonly iatOffsetSeconds?: number;
      readonly jti?: string;
      readonly replayLast?: boolean;
    },
  ): StoryStep =>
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

  connect: (user: UserRef, host: HostRef, options?: { readonly dpop?: DpopRef }): StoryStep =>
    step("user", `${user.userId} connects to ${host.id}`, (state) =>
      Effect.gen(function* () {
        const dpopRef = options?.dpop ?? DEFAULT_DPOP;
        const session = state.ensureDpop(dpopRef);
        yield* state.dpopHttp(user, dpopRef, "POST", `/v1/environments/${host.id}/connect`, {
          body: { clientProofKeyThumbprint: session.key.thumbprint },
        });
      }),
    ),

  registerDevice: (
    user: UserRef,
    device: DeviceRef,
    options?: { readonly dpop?: DpopRef },
  ): StoryStep =>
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
    user: UserRef,
    deviceOrId: DeviceRef | string,
    activityPushToken: string,
    options?: { readonly dpop?: DpopRef },
  ): StoryStep => {
    const deviceId = typeof deviceOrId === "string" ? deviceOrId : deviceOrId.deviceId;
    return step("user", `${user.userId} registers Live Activity for ${deviceId}`, (state) =>
      state
        .dpopHttp(user, options?.dpop ?? DEFAULT_DPOP, "POST", "/v1/mobile/live-activities", {
          body: { deviceId, activityPushToken },
        })
        .pipe(Effect.asVoid),
    );
  },

  listDevices: (user: UserRef, version: "v1" | "v2" = "v2"): StoryStep =>
    step("user", `${user.userId} lists devices (${version})`, (state) =>
      Effect.gen(function* () {
        const identity = state.ensureUser(user);
        yield* state.http("GET", `/${version}/client/devices`, {
          headers: { authorization: `Bearer ${identity.sessionToken}` },
        });
      }),
    ),

  listHostRequests: (user: UserRef): StoryStep =>
    step("user", `${user.userId} lists host requests`, (state) =>
      Effect.gen(function* () {
        const identity = state.ensureUser(user);
        yield* state.http("GET", "/v1/client/host-requests", {
          headers: { authorization: `Bearer ${identity.sessionToken}` },
        });
      }),
    ),

  approveHostRequest: (
    user: UserRef,
    host: HostRef,
    options?: { readonly thumbprintFrom?: HostRef },
  ): StoryStep =>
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

  approveHostRequestConcurrently: (user: UserRef, host: HostRef, count = 2): StoryStep =>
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

  rejectHostRequest: (user: UserRef, host: HostRef): StoryStep =>
    step("user", `${user.userId} rejects enrollment for ${host.id}`, (state) =>
      Effect.gen(function* () {
        const identity = state.ensureUser(user);
        const enrollment = state.getEnrollment(host);
        yield* state.http("POST", `/v1/client/host-requests/${enrollment.requestId}/reject`, {
          headers: { authorization: `Bearer ${identity.sessionToken}` },
        });
      }),
    ),

  createT3ChatLinkUrl: (user: UserRef): StoryStep =>
    step("user", `${user.userId} creates T3 Chat link URL`, (state) =>
      Effect.gen(function* () {
        const identity = state.ensureUser(user);
        yield* state.http("POST", "/v1/client/t3chat-link-requests", {
          headers: { authorization: `Bearer ${identity.sessionToken}` },
        });
      }),
    ),

  getT3ChatLink: (user: UserRef): StoryStep =>
    step("user", `${user.userId} reads T3 Chat link`, (state) =>
      Effect.gen(function* () {
        const identity = state.ensureUser(user);
        yield* state.http("GET", "/v1/client/t3chat-link", {
          headers: { authorization: `Bearer ${identity.sessionToken}` },
        });
      }),
    ),

  unlinkT3Chat: (user: UserRef): StoryStep =>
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
  ref: (id: string, options?: { readonly label?: string }): HostRef => ({
    _tag: "HostRef",
    id: EnvironmentId.make(id),
    label: options?.label ?? id,
  }),

  impostorOf: (host: HostRef): HostRef => ({
    _tag: "HostRef",
    id: host.id,
    label: `${host.label} (impostor)`,
    impostorOf: host,
  }),

  respondWith: (
    host: HostRef,
    options:
      | { readonly offline: true }
      | (Omit<HostResponderOptions, "signWithHost"> & { readonly signWithHost?: HostRef }),
  ): StoryStep =>
    step("host", `configure responder for ${host.id}`, (state) =>
      Effect.sync(() => {
        const linked = state.getLinkedHost(host);
        if ("offline" in options && options.offline) {
          state.ctx.http.hostResponders.delete(linked.hostname);
          return;
        }
        const hostIdentity = state.ensureHost(host);
        const { signWithHost, ...rest } = options as Omit<HostResponderOptions, "signWithHost"> & {
          readonly signWithHost?: HostRef;
        };
        state.ctx.http.registerHost(linked.hostname, hostIdentity, {
          ...rest,
          ...(signWithHost ? { signWithHost: state.ensureHost(signWithHost) } : {}),
        });
      }),
    ),

  setPreferences: (
    host: HostRef,
    prefs: { readonly holdWebhooksWhileOffline: boolean },
  ): StoryStep =>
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

  wakeHooks: (host: HostRef): StoryStep =>
    step("host", `${host.id} wakes held webhook inbox`, (state) =>
      Effect.gen(function* () {
        const linked = state.getLinkedHost(host);
        yield* state.http("POST", `/v1/environments/${host.id}/hooks/wake`, {
          headers: { authorization: `Bearer ${linked.environmentCredential}` },
        });
      }),
    ),

  registerRecovery: (
    host: HostRef,
    options?: {
      readonly cloudUser?: UserRef;
      readonly origin?: RelayManagedEndpointOrigin;
      readonly proofOrigin?: RelayManagedEndpointOrigin;
      readonly tunnelId?: string;
    },
  ): StoryStep =>
    step("host", `${host.id} registers tunnel recovery`, (state) =>
      Effect.gen(function* () {
        const hostIdentity = state.ensureHost(host);
        const linked = state.getLinkedHost(host);
        const cloudUserId = (options?.cloudUser ?? linked.owner).userId;
        const tunnelId = options?.tunnelId ?? linked.tunnelId!;
        const origin = options?.origin ?? { localHttpHost: "127.0.0.1", localHttpPort: 3773 };
        const proofOrigin = options?.proofOrigin ?? origin;
        const now = yield* state.nowSeconds;
        const proof = yield* signRecoveryProof({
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
    host: HostRef,
    options?: {
      readonly cloudUser?: UserRef;
      readonly origin?: RelayManagedEndpointOrigin;
    },
  ): StoryStep =>
    step("host", `${host.id} recovers managed tunnel`, (state) =>
      Effect.gen(function* () {
        const hostIdentity = state.ensureHost(host);
        const linked = state.getLinkedHost(host);
        const cloudUserId = (options?.cloudUser ?? linked.owner).userId;
        const origin = options?.origin ?? { localHttpHost: "127.0.0.1", localHttpPort: 3773 };
        const now = yield* state.nowSeconds;
        const proof = yield* signRecoveryProof({
          host: hostIdentity,
          cloudUserId,
          nowSeconds: now,
          action: "recover",
          origin,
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

  publishActivity: (
    host: HostRef,
    threadId: string,
    options?: Partial<RelayAgentActivityState> & {
      readonly overrideBodyState?: RelayAgentActivityState;
      readonly jti?: string;
    },
  ): StoryStep =>
    step(
      "host",
      `${host.id} publishes ${options?.phase ?? "running"} activity on ${threadId}`,
      (state) =>
        Effect.gen(function* () {
          const hostIdentity = state.ensureHost(host);
          const linked = state.getLinkedHost(host);
          const nowMs = yield* Clock.currentTimeMillis;
          const nowIso = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
          const { overrideBodyState, jti, ...stateOverrides } = options ?? {};
          const activity = makeActivityState(host.id, threadId, {
            updatedAt: nowIso,
            ...stateOverrides,
          });
          const proof = yield* signActivityPublishProof({
            host: hostIdentity,
            threadId,
            state: activity,
            nowSeconds: Math.floor(nowMs / 1_000),
            ...(jti === undefined ? {} : { jti }),
          });
          yield* state.http(
            "POST",
            `/v1/environments/${host.id}/threads/${encodeURIComponent(threadId)}/agent-activity`,
            {
              headers: {
                authorization: `Bearer ${linked.environmentCredential}`,
                "content-type": "application/json",
              },
              body: encodeJson({
                state: overrideBodyState ?? activity,
                proof,
              }),
            },
          );
        }),
    ),

  requestEnrollment: (
    host: HostRef,
    options?: {
      readonly address?: string;
      readonly ip?: string;
      readonly rawProof?: string;
    },
  ): StoryStep =>
    step(
      "host",
      `${host.id} requests enrollment${options?.address ? ` (${options.address})` : ""}`,
      (state) =>
        Effect.gen(function* () {
          const hostIdentity = state.ensureHost(host);
          const now = yield* state.nowSeconds;
          const proof =
            options?.rawProof ??
            (yield* signHostCreateProof({
              host: hostIdentity,
              nowSeconds: now,
              address: options?.address ?? "Owner@Example.Test",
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
    host: HostRef,
    options?: { readonly signer?: HostRef; readonly replayLast?: boolean },
  ): StoryStep =>
    step("host", `${host.id} polls enrollment${options?.replayLast ? " (replay)" : ""}`, (state) =>
      Effect.gen(function* () {
        const hostIdentity = state.ensureHost(host);
        const enrollment = state.getEnrollment(host);
        let proof: string;
        if (options?.replayLast && enrollment.lastPollProof) {
          proof = enrollment.lastPollProof;
        } else {
          const now = yield* state.nowSeconds;
          proof = yield* signHostActionProof({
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

  cancelEnrollment: (host: HostRef): StoryStep =>
    step("host", `${host.id} cancels enrollment`, (state) =>
      Effect.gen(function* () {
        const hostIdentity = state.ensureHost(host);
        const enrollment = state.getEnrollment(host);
        const now = yield* state.nowSeconds;
        const proof = yield* signHostActionProof({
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
    host: HostRef,
    options?: { readonly signer?: HostRef; readonly challenge?: string },
  ): StoryStep =>
    step("host", `${host.id} links via enrollment`, (state) =>
      Effect.gen(function* () {
        const enrollment = state.getEnrollment(host);
        const challenge = options?.challenge ?? enrollment.challenge;
        if (!challenge) {
          return yield* failStep({ message: "no enrollment challenge available; poll first" });
        }
        const hostIdentity = state.ensureHost(options?.signer ?? host);
        const now = yield* state.nowSeconds;
        const proof = yield* signLinkProof({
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
      readonly preferences?: Partial<DevicePreferences>;
    },
  ): DeviceRef => ({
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
    preferences: { ...ALL_ENABLED_PREFERENCES, ...options?.preferences },
  }),

  android: (
    deviceId: string,
    options?: {
      readonly label?: string;
      readonly androidApiLevel?: number;
      readonly appVersion?: string;
      readonly pushToken?: string | null;
      readonly preferences?: Partial<DevicePreferences>;
    },
  ): DeviceRef => ({
    _tag: "DeviceRef",
    deviceId,
    label: options?.label ?? deviceId,
    platform: "android",
    androidApiLevel: options?.androidApiLevel ?? 35,
    appVersion: options?.appVersion ?? "2.4.0",
    pushToken: options?.pushToken === undefined ? `fcm-${deviceId}` : options.pushToken,
    preferences: { ...ALL_ENABLED_PREFERENCES, ...options?.preferences },
  }),
};

// ── Hook / Webhook / Telemetry actors ───────────────────────────────────────────────────────

export const Hook = {
  send: (
    host: HostRef | null,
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
  ): StoryStep =>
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

  drainInbox: (host: HostRef): StoryStep =>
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
  ): StoryStep =>
    step(
      "webhook",
      `clerk ${String(payload.type ?? "event")}${options?.invalidSignature ? " (bad sig)" : ""}`,
      (state) =>
        Effect.gen(function* () {
          const now = yield* state.nowSeconds;
          const signed = signClerkWebhook(payload, now, options);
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
  ): StoryStep =>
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
  pauseFor: (duration: Duration.Input): StoryStep =>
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

  setConnections: (host: HostRef, connections: number): StoryStep =>
    step("cloudflare", `${host.id} connections = ${connections}`, (state) =>
      Effect.sync(() => {
        const tunnelId = state.getLinkedHost(host).tunnelId!;
        state.ctx.cloudflare.tunnels.get(tunnelId)!.connections = connections;
      }),
    ),

  failTunnelOp: (
    op: string,
    options?: { readonly once?: boolean; readonly cause?: unknown },
  ): StoryStep =>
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

  clearFailures: (): StoryStep =>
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
  }): StoryStep => Cloudflare.seedManagedTunnels([spec], `seed tunnel ${spec.id} (${spec.status})`),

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
  ): StoryStep =>
    step("cloudflare", label ?? `seed ${specs.length} managed tunnels`, (state) =>
      Effect.gen(function* () {
        const prefix = `t3coderelay-managedendpoint-${TEST_NAMESPACE}-`;
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const linkRows: Array<typeof relayEnvironmentLinks.$inferInsert> = [];
        const allocationRows: Array<typeof relayManagedEndpointAllocations.$inferInsert> = [];
        for (const spec of specs) {
          const name = spec.nameOverride ?? `${prefix}${spec.suffix}`;
          const hostname = `${TEST_NAMESPACE}-${spec.suffix}.${TEST_TUNNEL_DOMAIN}`;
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
          yield* Effect.promise(() => state.ctx.db.insert(relayEnvironmentLinks).values(linkRows));
          yield* Effect.promise(() =>
            state.ctx.db.insert(relayManagedEndpointAllocations).values(allocationRows),
          );
        }
      }),
    ),
};

export const External = {
  setT3ChatLink: (user: UserRef, link: RelayT3ChatLink | null): StoryStep =>
    step("external", `set T3 Chat link for ${user.userId}`, (state) =>
      Effect.sync(() => {
        state.ctx.http.t3ChatLinks.set(user.userId, link);
      }),
    ),

  setApnsResponder: (fn: Parameters<StoryState["ctx"]["http"]["setApnsResponder"]>[0]): StoryStep =>
    step("external", fn ? "configure APNs responder" : "reset APNs responder", (state) =>
      Effect.sync(() => {
        state.ctx.http.setApnsResponder(fn);
      }),
    ),

  setSourceMap: (key: string, map: string): StoryStep =>
    step("external", `register source map ${key}`, (state) =>
      Effect.sync(() => {
        state.ctx.sourceMaps.set(key, map);
      }),
    ),

  failNextEmail: (message = "smtp transient"): StoryStep =>
    step("external", `fail next email (${message})`, (state) =>
      Effect.sync(() => {
        state.ctx.emails.failNext(new Error(message));
      }),
    ),

  setRateLimit: (
    limiter: keyof StoryState["ctx"]["rateLimits"],
    fn: (key: string) => boolean,
  ): StoryStep =>
    step("external", `configure rate limit ${limiter}`, (state) =>
      Effect.sync(() => {
        state.ctx.rateLimits[limiter] = fn;
      }),
    ),

  clearRecorded: (kind: "apns" | "fcm" | "axiom" | "spans" | "hookInboxCleared"): StoryStep =>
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
