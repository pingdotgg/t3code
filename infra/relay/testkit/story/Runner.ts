import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  RelayAccessTokenType,
  RelayDpopTokenExchangeGrantType,
  RelayEnvironmentConnectScope,
  RelayEnvironmentLinkResponse,
  RelayEnvironmentStatusScope,
  RelayJwtSubjectTokenType,
  RelayMobileClientId,
  RelayMobileRegistrationScope,
  type RelayPublicClientId,
} from "@t3tools/contracts/relay";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as DeploymentConfig from "../../src/deploymentConfig.ts";
import type * as ManagedEndpointReaper from "../../src/environments/ManagedEndpointReaper.ts";
import * as Boundaries from "./Boundaries.ts";
import * as Crypto from "./Crypto.ts";
import * as Report from "./Report.ts";

export const DEFAULT_START_TIME = Date.parse("2026-07-01T12:00:00.000Z");

const decodeLinkResponse = Schema.decodeUnknownEffect(RelayEnvironmentLinkResponse);
const isStepFailed = Schema.is(Report.StepFailed);
const encodeJson = (value: unknown) => JSON.stringify(value);

export interface StoryResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly body: unknown;
  readonly text: string;
}

export interface UserRef {
  readonly _tag: "UserRef";
  readonly userId: string;
  readonly email?: string | null;
  readonly verifiedEmails?: ReadonlyArray<string>;
  readonly sessionToken?: string;
  readonly oauthToken?: string;
}

export interface HostRef {
  readonly _tag: "HostRef";
  readonly id: EnvironmentId;
  readonly label: string;
  readonly impostorOf?: HostRef;
}

export interface DpopRef {
  readonly _tag: "DpopRef";
  readonly name: string;
}

export interface DevicePreferences {
  readonly liveActivitiesEnabled: boolean;
  readonly notificationsEnabled: boolean;
  readonly notifyOnApproval: boolean;
  readonly notifyOnInput: boolean;
  readonly notifyOnCompletion: boolean;
  readonly notifyOnFailure: boolean;
}

export const ALL_ENABLED_PREFERENCES: DevicePreferences = {
  liveActivitiesEnabled: true,
  notificationsEnabled: true,
  notifyOnApproval: true,
  notifyOnInput: true,
  notifyOnCompletion: true,
  notifyOnFailure: true,
};

export interface DeviceRef {
  readonly _tag: "DeviceRef";
  readonly deviceId: string;
  readonly label: string;
  readonly platform: "ios" | "android";
  readonly iosMajorVersion?: number;
  readonly androidApiLevel?: number;
  readonly appVersion?: string;
  readonly bundleId?: string;
  readonly apsEnvironment?: "sandbox" | "production";
  readonly pushToken?: string | null;
  readonly pushToStartToken?: string | null;
  readonly preferences: DevicePreferences;
}

export interface LinkedHostState {
  readonly owner: UserRef;
  readonly environmentCredential: string;
  readonly endpoint: {
    readonly httpBaseUrl: string;
    readonly wsBaseUrl: string;
    readonly providerKind: "manual" | "cloudflare_tunnel" | "t3_relay";
  };
  readonly hostname: string;
  readonly tunnelId: string | null;
  readonly tunnelName: string | null;
  readonly endpointKey: string | null;
}

export interface HostEnrollmentState {
  readonly requestId: string;
  challenge: string | null;
  lastPollProof?: string;
}

export interface DpopSessionState {
  readonly key: Crypto.TestDpopKey;
  readonly accessTokens: Map<string, string>;
  lastExchangeProof?: string;
  lastResourceProof?: string;
}

export interface StoryState {
  readonly ctx: Boundaries.RelayTestContext;
  readonly startTime: number;
  readonly exchanges: Array<Report.RecordedExchange>;
  lastResponse: StoryResponse | undefined;
  lastChallenge: string | undefined;
  lastLinkProof: string | undefined;
  readonly capturedPublishes: Map<
    string,
    { readonly url: string; readonly headers: Record<string, string>; readonly body: string }
  >;
  /** The last sweep, merged with what the release queue consumer then did with its jobs. */
  lastSweep:
    | (ManagedEndpointReaper.ManagedEndpointSweepResult &
        Effect.Success<ReturnType<Boundaries.RelayTestContext["drainTunnelReleaseQueue"]>>)
    | undefined;
  lastApnsBatch: ReadonlyArray<unknown>;
  lastConcurrentStatuses: ReadonlyArray<number>;
  readonly ensureUser: (ref: UserRef) => Boundaries.FakeIdentityUser;
  readonly ensureHost: (ref: HostRef) => Crypto.TestHostIdentity;
  readonly ensureDpop: (ref: DpopRef) => DpopSessionState;
  readonly getLinkedHost: (ref: HostRef) => LinkedHostState;
  readonly setLinkedHost: (ref: HostRef, state: LinkedHostState) => void;
  readonly getEnrollment: (ref: HostRef) => HostEnrollmentState;
  readonly setEnrollment: (ref: HostRef, state: HostEnrollmentState) => void;
  readonly nowSeconds: Effect.Effect<number>;
  readonly http: (
    method: string,
    path: string,
    init?: Omit<RequestInit, "method">,
  ) => Effect.Effect<StoryResponse>;
  readonly dpopHttp: (
    user: UserRef,
    dpop: DpopRef,
    method: string,
    path: string,
    options?: {
      readonly body?: unknown;
      readonly missingAth?: boolean;
      readonly iatOffsetSeconds?: number;
      readonly jti?: string;
      readonly replayLast?: boolean;
    },
  ) => Effect.Effect<StoryResponse>;
  readonly ensureDpopToken: (
    user: UserRef,
    dpop: DpopRef,
    options?: { readonly clientId?: RelayPublicClientId; readonly scope?: string },
  ) => Effect.Effect<string>;
  readonly recordLinkResponse: (
    owner: UserRef,
    host: HostRef,
    response: StoryResponse,
    registerResponder?: boolean,
  ) => Effect.Effect<LinkedHostState>;
}

export interface StoryStep {
  readonly kind: string;
  readonly summary: string;
  readonly run: (state: StoryState) => Effect.Effect<void, Report.StepFailed>;
}

export type Steps = StoryStep | ReadonlyArray<StoryStep>;

export interface StoryOptions extends Boundaries.RelayContextOptions {
  readonly name?: string;
  readonly startTime?: number | string;
}

export interface StoryRunner {
  (...steps: ReadonlyArray<Steps>): Effect.Effect<void, Report.StoryFailure>;
}

export const failStep = (input: {
  readonly message: string;
  readonly expected?: string;
  readonly actual?: string;
  readonly label?: string;
  readonly detail?: string;
}) => new Report.StepFailed(input);

const endpointKeyFromTunnelName = (tunnelName: string | null): string | null => {
  if (!tunnelName) return null;
  const prefix = DeploymentConfig.managedEndpointTunnelNamePrefix(Crypto.TEST_NAMESPACE);
  return tunnelName.startsWith(prefix) ? tunnelName.slice(prefix.length) : null;
};

const toStepFailed = (cause: Cause.Cause<Report.StepFailed>): Report.StepFailed => {
  const squashed = Cause.squash(cause);
  if (isStepFailed(squashed)) return squashed;
  if (squashed instanceof Error) {
    return new Report.StepFailed({
      message: squashed.message,
      detail: squashed.message,
    });
  }
  return new Report.StepFailed({ message: String(squashed), detail: String(squashed) });
};

const runStory = Effect.fn("RelayStory.run")(function* (
  options: StoryOptions,
  input: ReadonlyArray<Steps>,
) {
  const startTime =
    typeof options.startTime === "string"
      ? Date.parse(options.startTime)
      : (options.startTime ?? DEFAULT_START_TIME);
  yield* TestClock.setTime(startTime);

  const ctx = yield* Boundaries.makeRelayTestContext(options);
  const steps: ReadonlyArray<StoryStep> = input.flat();
  const exchanges: Array<Report.RecordedExchange> = [];
  const users = new Map<string, Boundaries.FakeIdentityUser>();
  const hosts = new Map<HostRef, Crypto.TestHostIdentity>();
  const dpops = new Map<string, DpopSessionState>();
  const linkedHosts = new Map<string, LinkedHostState>();
  const enrollments = new Map<string, HostEnrollmentState>();

  const ensureUser = (ref: UserRef): Boundaries.FakeIdentityUser => {
    const existing = users.get(ref.userId);
    if (existing) return existing;
    const created = ctx.identity.addUser(ref.userId, {
      ...(ref.email === undefined ? {} : { email: ref.email }),
      ...(ref.verifiedEmails === undefined ? {} : { verifiedEmails: ref.verifiedEmails }),
      ...(ref.sessionToken === undefined ? {} : { sessionToken: ref.sessionToken }),
      ...(ref.oauthToken === undefined ? {} : { oauthToken: ref.oauthToken }),
    });
    users.set(ref.userId, created);
    return created;
  };

  const ensureHost = (ref: HostRef): Crypto.TestHostIdentity => {
    const existing = hosts.get(ref);
    if (existing) return existing;
    const created = Crypto.makeTestHost(ref.id);
    hosts.set(ref, created);
    return created;
  };

  const ensureDpop = (ref: DpopRef): DpopSessionState => {
    const existing = dpops.get(ref.name);
    if (existing) return existing;
    const created: DpopSessionState = {
      key: Crypto.makeTestDpopKey(),
      accessTokens: new Map(),
    };
    dpops.set(ref.name, created);
    return created;
  };

  const nowSeconds = Effect.map(Clock.currentTimeMillis, (ms) => Math.floor(ms / 1_000));

  const http = Effect.fn("RelayStory.http")(function* (
    method: string,
    path: string,
    init?: Omit<RequestInit, "method">,
  ) {
    const res = yield* ctx.fetch(path, { ...init, method });
    exchanges.push({ method: method.toUpperCase(), path, status: res.status });
    state.lastResponse = res;
    return res;
  });

  const ensureDpopToken = Effect.fn("RelayStory.ensureDpopToken")(function* (
    userRef: UserRef,
    dpopRef: DpopRef,
    tokenOptions?: { readonly clientId?: RelayPublicClientId; readonly scope?: string },
  ) {
    const session = ensureDpop(dpopRef);
    const cachedToken = session.accessTokens.get(userRef.userId);
    if (cachedToken !== undefined) return cachedToken;
    const user = ensureUser(userRef);
    const clientId = tokenOptions?.clientId ?? RelayMobileClientId;
    const scope =
      tokenOptions?.scope ??
      (clientId === RelayMobileClientId
        ? `${RelayEnvironmentConnectScope} ${RelayEnvironmentStatusScope} ${RelayMobileRegistrationScope}`
        : `${RelayEnvironmentConnectScope} ${RelayEnvironmentStatusScope}`);
    const iat = yield* nowSeconds;
    const proof = session.key.signProof({
      method: "POST",
      url: `${Crypto.TEST_RELAY_ISSUER}/v1/client/dpop-token`,
      iat,
    });
    const form = new URLSearchParams({
      grant_type: RelayDpopTokenExchangeGrantType,
      subject_token: user.sessionToken,
      subject_token_type: RelayJwtSubjectTokenType,
      requested_token_type: RelayAccessTokenType,
      resource: Crypto.TEST_RELAY_ISSUER,
      scope,
      client_id: clientId,
    });
    const res = yield* http("POST", "/v1/client/dpop-token", {
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        dpop: proof,
      },
      body: form.toString(),
    });
    if (res.status !== 200) {
      return yield* Effect.die(`dpop-token exchange failed: ${res.status} ${res.text}`);
    }
    const token = (res.body as { readonly access_token: string }).access_token;
    session.accessTokens.set(userRef.userId, token);
    session.lastExchangeProof = proof;
    return token;
  });

  const dpopHttp = Effect.fn("RelayStory.dpopHttp")(function* (
    userRef: UserRef,
    dpopRef: DpopRef,
    method: string,
    path: string,
    opts?: {
      readonly body?: unknown;
      readonly missingAth?: boolean;
      readonly iatOffsetSeconds?: number;
      readonly jti?: string;
      readonly replayLast?: boolean;
    },
  ) {
    const accessToken = yield* ensureDpopToken(userRef, dpopRef);
    const session = ensureDpop(dpopRef);
    const upper = method.toUpperCase();
    const url = path.startsWith("http")
      ? path
      : `${Crypto.TEST_RELAY_ISSUER}${path.startsWith("/") ? path : `/${path}`}`;
    let proof: string;
    if (opts?.replayLast && session.lastResourceProof) {
      proof = session.lastResourceProof;
    } else {
      const iat = (yield* nowSeconds) + (opts?.iatOffsetSeconds ?? 0);
      proof = session.key.signProof({
        method: upper,
        url,
        iat,
        ...(opts?.jti === undefined ? {} : { jti: opts.jti }),
        ...(opts?.missingAth ? {} : { accessToken }),
      });
      session.lastResourceProof = proof;
    }
    return yield* http(upper, path, {
      headers: {
        authorization: `DPoP ${accessToken}`,
        dpop: proof,
        ...(opts?.body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(opts?.body !== undefined ? { body: encodeJson(opts.body) } : {}),
    });
  });

  const recordLinkResponse = Effect.fn("RelayStory.recordLinkResponse")(function* (
    owner: UserRef,
    hostRef: HostRef,
    response: StoryResponse,
    registerResponder = true,
  ) {
    const host = ensureHost(hostRef);
    const decoded = yield* decodeLinkResponse(response.body).pipe(Effect.orDie);
    const hostname = new URL(decoded.endpoint.httpBaseUrl).hostname;
    const tunnelName = decoded.endpointRuntime?.tunnelName ?? null;
    const linked: LinkedHostState = {
      owner,
      environmentCredential: decoded.environmentCredential,
      endpoint: decoded.endpoint,
      hostname,
      tunnelId: decoded.endpointRuntime?.tunnelId ?? null,
      tunnelName,
      endpointKey: endpointKeyFromTunnelName(tunnelName),
    };
    linkedHosts.set(hostRef.id, linked);
    if (registerResponder) {
      ctx.http.registerHost(hostname, host);
    }
    return linked;
  });

  const state: StoryState = {
    ctx,
    startTime,
    exchanges,
    lastResponse: undefined,
    lastChallenge: undefined,
    lastLinkProof: undefined,
    capturedPublishes: new Map(),
    lastSweep: undefined,
    lastApnsBatch: [],
    lastConcurrentStatuses: [],
    ensureUser,
    ensureHost,
    ensureDpop,
    getLinkedHost: (ref) => {
      const linked = linkedHosts.get(ref.id);
      if (!linked) {
        throw new Error(`Host '${ref.id}' has not been linked in this story yet.`);
      }
      return linked;
    },
    setLinkedHost: (ref, linked) => {
      linkedHosts.set(ref.id, linked);
    },
    getEnrollment: (ref) => {
      const enrollment = enrollments.get(ref.id);
      if (!enrollment) {
        throw new Error(`Host '${ref.id}' has no enrollment request in this story yet.`);
      }
      return enrollment;
    },
    setEnrollment: (ref, enrollment) => {
      enrollments.set(ref.id, enrollment);
    },
    nowSeconds,
    http,
    dpopHttp,
    ensureDpopToken,
    recordLinkResponse,
  };

  const reports: Array<Report.StepReport> = steps.map((step, index) => ({
    step: index + 1,
    kind: step.kind,
    status: "not-run",
    summary: step.summary,
  }));

  for (let index = 0; index < steps.length; index++) {
    const step = steps[index]!;
    const exit = yield* Effect.exit(step.run(state));
    if (Exit.isSuccess(exit)) {
      reports[index] = { ...reports[index]!, status: "passed" };
      continue;
    }
    const failure = toStepFailed(exit.cause);
    reports[index] = { ...reports[index]!, status: "failed" };
    const rendered = Report.renderReport({
      failure,
      steps: reports,
      exchanges,
      boundaryCalls: ctx.boundaryCalls,
    });
    const label = options.name ? `${options.name} ` : "";
    return yield* new Report.StoryFailure({
      step: index + 1,
      message: `Story ${label}failed at step ${index + 1} (${step.kind}): ${failure.message}\n${rendered}`,
      reason: failure.message,
      steps: reports,
    });
  }

  const problems = yield* ctx.verifyActivityCopies();
  if (problems.length > 0) {
    const reason = `Activity objects disagree with Postgres:\n${problems.join("\n")}`;
    return yield* new Report.StoryFailure({
      step: steps.length,
      message: reason,
      reason,
      steps: reports,
    });
  }
});

export const make =
  (options: StoryOptions = {}): StoryRunner =>
  (...steps) =>
    runStory(options, steps).pipe(Effect.scoped);
