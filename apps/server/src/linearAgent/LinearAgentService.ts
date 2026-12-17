/**
 * The facade over the Linear agent that RPC, CLI, HTTP and MCP use: the status the wizard and
 * Settings render, and every setup mutation. Mutations refuse while a managed policy forbids it.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- The public URL self-test needs a nonce and an HMAC.
import * as NodeCrypto from "node:crypto";
import {
  LINEAR_AGENT_NEW_APP_URL,
  LINEAR_AGENT_PING_PATH,
  LINEAR_AGENT_SCOPES,
  LINEAR_AGENT_APP_EVENTS,
  LINEAR_AGENT_AUTHORIZATION_EVENTS,
  LinearAgentError,
  LinearAgentPublicUrlCheckResult,
  LinearAgentStatus,
  type LinearAgentCheckPublicUrlInput,
  type LinearAgentInstall,
  type LinearAgentListProjectsInput,
  type LinearAgentListProjectsResult,
  type LinearAgentListTeamsResult,
  type LinearAgentOverallState,
  type LinearAgentSaveAppInput,
  type LinearAgentSaveProjectDefaultInput,
  type LinearAgentSaveRouteInput,
  type LinearAgentSessionLink,
  type LinearAgentStartInstallInput,
  type LinearAgentStartInstallResult,
  type LinearAgentStartTestInput,
  type LinearAgentTeamRoute,
  type LinearAgentWizardStep,
} from "@t3tools/contracts";
import {
  LinearAgentApi,
  type LinearAgentApiError,
} from "@t3tools/issue-tracker-linear/server/LinearAgentApi";
import { normalizePublicUrl } from "@t3tools/shared/publicUrl";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as PublicAccess from "../publicAccess/PublicAccess.ts";
import { response as responseActivity, thought as thoughtActivity } from "./activityMapping.ts";
import * as LinearAgentOAuth from "./LinearAgentOAuth.ts";
import * as LinearAgentOutbox from "./LinearAgentOutbox.ts";
import * as LinearAgentStore from "./LinearAgentStore.ts";
import { armTestProgress, patchTestProgress, readTestProgress } from "./testProgress.ts";

const DEFAULT_APP_NAME = "J4 Code";
const PING_TIMEOUT = "10 seconds";
/** A ping answer is a few dozen bytes; whatever sends more is not this server. */
const PING_MAX_BYTES = 4_096;
/** A connected workspace that never delivered a webhook this long after install is suspicious. */
const FIRST_DELIVERY_GRACE_MS = 10 * 60_000;
const TEST_GRACE_MS = 2 * 60_000;
const SESSION_LIMIT = 200;

const CONFIG = {
  enabled: "enabled",
  clientId: "client_id",
  appName: "app_name",
  publicUrlCheck: "public_url_check",
  appUrl: "app_url",
  lastDeliveryAt: "last_delivery_at",
  testStartedAt: "test_started_at",
} as const;

const encodeCheck = Schema.encodeSync(Schema.fromJsonString(LinearAgentPublicUrlCheckResult));
const decodeCheck = Schema.decodeUnknownOption(
  Schema.fromJsonString(LinearAgentPublicUrlCheckResult),
);
const PingBody = Schema.Struct({ proof: Schema.String });
const decodePing = Schema.decodeUnknownOption(Schema.fromJsonString(PingBody));
const statusEquivalence = Schema.toEquivalence(LinearAgentStatus);

// Per process: another J4 server behind the same tunnel cannot answer for this one.
const PING_KEY = NodeCrypto.randomBytes(32);

/** What this server answers to a self-test nonce. */
export const pingProof = (nonce: string) =>
  NodeCrypto.createHmac("sha256", PING_KEY).update(nonce).digest("hex");

const fail = (code: LinearAgentError["code"], message: string) =>
  new LinearAgentError({ code, message });

const isoNow = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

export interface PolicyBlock {
  readonly organization: string;
  readonly reason: string;
  readonly code: NonNullable<LinearAgentStatus["blockedReasonCode"]>;
}

/** Why the managed policy forbids the Linear agent, or null. public access and webhooks both matter. */
export function policyBlock(
  policy: Pick<ManagedPolicy.ManagedPolicy["Service"], "document">,
): PolicyBlock | null {
  const linear = ManagedPolicy.deniedBy(policy, "linearAgent");
  if (linear !== undefined) {
    return { organization: linear, reason: "the Linear agent is off", code: "linear-agent" };
  }
  const organization = policy.document?.organization;
  if (organization !== undefined && !ManagedLimits.allowsPublicAccess(policy)) {
    return { organization, reason: "public access is off", code: "public-access" };
  }
  const webhooks = ManagedPolicy.deniedBy(policy, "webhookTasks");
  if (webhooks !== undefined) {
    return { organization: webhooks, reason: "webhooks are off", code: "webhook-tasks" };
  }
  return null;
}

export const blockedMessage = (block: PolicyBlock) => `Blocked by ${block.organization} policy`;

const describeError = (error: unknown): string => {
  const parts: Array<string> = [];
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current !== undefined && current !== null; depth += 1) {
    if (typeof current === "object") {
      if ("message" in current) parts.push(String(current.message));
      current = "cause" in current ? current.cause : undefined;
    } else {
      parts.push(String(current));
      break;
    }
  }
  return parts.join(" ").toLowerCase();
};

const classifyFailure = (error: unknown): LinearAgentPublicUrlCheckResult["failure"] => {
  if (typeof error === "object" && error !== null && "_tag" in error) {
    if (error._tag === "TimeoutError") return "timeout";
  }
  const text = describeError(error);
  if (/enotfound|eai_again|getaddrinfo|dns/u.test(text)) return "dns";
  if (/cert|tls|ssl|self.signed|unable to verify/u.test(text)) return "tls";
  if (/timeout|timed out/u.test(text)) return "timeout";
  return "unreachable";
};

const failureMessage = (failure: NonNullable<LinearAgentPublicUrlCheckResult["failure"]>) => {
  switch (failure) {
    case "invalid":
      return "That is not a usable URL.";
    case "dns":
      return "The name does not resolve. Check the spelling and your DNS record.";
    case "tls":
      return "The TLS certificate was refused. Use a certificate from a public authority.";
    case "timeout":
      return "The host did not answer in time. Check the tunnel or port forwarding.";
    case "unreachable":
      return "The host could not be reached. Check that the tunnel or port forwarding is up.";
    case "other-host":
      return "Something answered, but it is not this server. Check where the URL points.";
  }
};

export const toLink = (row: LinearAgentStore.SessionRow): LinearAgentSessionLink => ({
  sessionId: row.sessionId,
  organizationId: row.organizationId,
  issueIdentifier: row.issueIdentifier,
  url: row.issueUrl,
  kind: row.kind,
  threadId: row.threadId as LinearAgentSessionLink["threadId"],
  pipelineRunId: row.pipelineRunId as LinearAgentSessionLink["pipelineRunId"],
  state: row.state,
  updatedAt: row.updatedAt as LinearAgentSessionLink["updatedAt"],
});

export class LinearAgentService extends Context.Service<
  LinearAgentService,
  {
    readonly blocked: Effect.Effect<PolicyBlock | null>;
    readonly status: Effect.Effect<LinearAgentStatus>;
    readonly watchStatus: Stream.Stream<LinearAgentStatus>;
    readonly watchSessions: Stream.Stream<ReadonlyArray<LinearAgentSessionLink>>;
    readonly sessions: Effect.Effect<ReadonlyArray<LinearAgentSessionLink>>;
    readonly saveApp: (
      input: LinearAgentSaveAppInput,
    ) => Effect.Effect<LinearAgentStatus, LinearAgentError>;
    readonly checkPublicUrl: (
      input: LinearAgentCheckPublicUrlInput,
    ) => Effect.Effect<LinearAgentPublicUrlCheckResult, LinearAgentError>;
    readonly startInstall: (
      input: LinearAgentStartInstallInput,
    ) => Effect.Effect<LinearAgentStartInstallResult, LinearAgentError>;
    readonly disconnectWorkspace: (
      organizationId: string,
    ) => Effect.Effect<LinearAgentStatus, LinearAgentError>;
    readonly remove: Effect.Effect<LinearAgentStatus, LinearAgentError>;
    readonly setEnabled: (enabled: boolean) => Effect.Effect<LinearAgentStatus, LinearAgentError>;
    readonly listTeams: (
      organizationId: string,
    ) => Effect.Effect<LinearAgentListTeamsResult, LinearAgentError>;
    readonly saveRoute: (
      input: LinearAgentSaveRouteInput,
    ) => Effect.Effect<LinearAgentStatus, LinearAgentError>;
    readonly listProjects: (
      input: LinearAgentListProjectsInput,
    ) => Effect.Effect<LinearAgentListProjectsResult, LinearAgentError>;
    /** A null pipeline removes the project's default. */
    readonly saveProjectDefault: (
      input: LinearAgentSaveProjectDefaultInput,
    ) => Effect.Effect<LinearAgentStatus, LinearAgentError>;
    readonly startTest: (
      input: LinearAgentStartTestInput,
    ) => Effect.Effect<LinearAgentStatus, LinearAgentError>;
    /** Sessions for agents (MCP), newest first. */
    readonly listSessionRows: (input: {
      readonly activeOnly?: boolean | undefined;
      readonly limit?: number | undefined;
    }) => Effect.Effect<ReadonlyArray<LinearAgentStore.SessionRow>, LinearAgentError>;
    /** The session `sessionId` names, else the one bound to `threadId`, with its unsent count. */
    readonly inspectSession: (input: {
      readonly sessionId?: string | undefined;
      readonly threadId?: string | undefined;
    }) => Effect.Effect<
      { readonly session: LinearAgentStore.SessionRow; readonly unsent: number },
      LinearAgentError
    >;
    /** Queues a thought or response on a session that is still active. */
    readonly postActivity: (input: {
      readonly sessionId?: string | undefined;
      readonly threadId?: string | undefined;
      readonly type: "thought" | "response";
      readonly body: string;
    }) => Effect.Effect<boolean, LinearAgentError>;
    /** A verified webhook arrived: stamps the time and ticks the test checklist. */
    readonly recordDelivery: Effect.Effect<void>;
    /** Wakes status subscribers after a change made outside this service. */
    readonly notifyChanged: Effect.Effect<void>;
  }
>()("t3/linearAgent/LinearAgentService") {}

const make = Effect.gen(function* () {
  const store = yield* LinearAgentStore.LinearAgentStore;
  const oauth = yield* LinearAgentOAuth.LinearAgentOAuth;
  const outbox = yield* LinearAgentOutbox.LinearAgentOutbox;
  const api = yield* LinearAgentApi;
  const httpClient = yield* HttpClient.HttpClient;
  const policy = yield* ManagedPolicy.ManagedPolicy;
  const publicAccess = yield* PublicAccess.PublicAccess;
  const resolveBase = publicAccess.resolveUrl;

  const notifyChanged = store.notifyChanged;
  const blocked = Effect.sync(() => policyBlock(policy));

  const allowed = Effect.fn("LinearAgentService.allowed")(function* () {
    const block = policyBlock(policy);
    if (block !== null) return yield* fail("blocked-by-policy", blockedMessage(block));
  });

  const readEnabled = Effect.fn("LinearAgentService.readEnabled")(function* () {
    return (yield* store.getConfig(CONFIG.enabled)) === "1";
  });

  const stepsDone = (input: {
    readonly publicUrl: string | null;
    readonly check: LinearAgentPublicUrlCheckResult | null;
    readonly clientId: string | null;
    readonly clientSecretHint: string | null;
    readonly webhookSecretHint: string | null;
    readonly installs: ReadonlyArray<LinearAgentInstall>;
    readonly routes: ReadonlyArray<LinearAgentTeamRoute>;
    readonly workLaunched: boolean;
  }): ReadonlyArray<[LinearAgentWizardStep, boolean]> => [
    ["public-url", input.publicUrl !== null && input.check?.ok === true],
    [
      "create-app",
      input.clientId !== null &&
        input.clientSecretHint !== null &&
        input.webhookSecretHint !== null,
    ],
    ["install", input.installs.some((install) => install.status === "connected")],
    // A route without a project falls back to the issue tracker binding.
    ["route", input.routes.some((route) => route.enabled)],
    ["test", input.workLaunched],
  ];

  const sessions: LinearAgentService["Service"]["sessions"] = store
    .listSessions({ limit: SESSION_LIMIT })
    .pipe(Effect.map((rows) => rows.map(toLink)));

  /** The status, and when its time-based warnings next change (null: not on their own). */
  const readStatus = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const block = policyBlock(policy);
    const enabled = yield* readEnabled();
    const publicUrl = Option.getOrNull(yield* resolveBase);
    const appUrl = yield* store.getConfig(CONFIG.appUrl);
    const publicUrlChanged = appUrl !== null && appUrl !== publicUrl;
    const check = decodeCheck(yield* store.getConfig(CONFIG.publicUrlCheck));
    const publicUrlCheck =
      Option.isSome(check) && check.value.url === publicUrl ? check.value : null;
    const clientId = yield* store.getConfig(CONFIG.clientId);
    const clientSecretHint = yield* oauth.secretHint(LinearAgentOAuth.CLIENT_SECRET);
    const webhookSecretHint = yield* oauth.secretHint(LinearAgentOAuth.WEBHOOK_SECRET);
    const installs = yield* store.listInstalls;
    const routes = yield* store.listRoutes;
    const projectDefaults = yield* store.listProjectDefaults;
    const test = yield* readTestProgress(store);
    const lastDeliveryAt = yield* store.getConfig(CONFIG.lastDeliveryAt);
    const testStartedAt = Number(yield* store.getConfig(CONFIG.testStartedAt));
    const appName = (yield* store.getConfig(CONFIG.appName)) ?? DEFAULT_APP_NAME;
    const pathToken =
      publicUrl === null
        ? null
        : yield* oauth.pathToken(false).pipe(Effect.orElseSucceed(() => null));
    const callbackUrls = yield* oauth.callbackUrls;

    const done = stepsDone({
      publicUrl,
      check: publicUrlCheck,
      clientId,
      clientSecretHint,
      webhookSecretHint,
      installs,
      routes,
      workLaunched: test.workLaunched,
    });
    const resumeStep = done.find(([, finished]) => !finished)?.[0] ?? "test";

    const connected = installs.filter((install) => install.status === "connected");
    const firstInstall =
      connected.length === 0
        ? undefined
        : Math.min(...connected.map((install) => Date.parse(install.installedAt)));
    const testDeadline =
      Number.isFinite(testStartedAt) && testStartedAt > 0 && !test.webhookReceived
        ? testStartedAt + TEST_GRACE_MS
        : null;
    const deliveryDeadline =
      lastDeliveryAt === null && firstInstall !== undefined && Number.isFinite(firstInstall)
        ? firstInstall + FIRST_DELIVERY_GRACE_MS
        : null;
    const deadlines = [testDeadline, deliveryDeadline].filter(
      (deadline): deadline is number => deadline !== null,
    );
    // Without a current address the notice for that applies, not a guess about the webhook.
    const webhookMaybeDisabled =
      connected.length > 0 &&
      publicUrl !== null &&
      !publicUrlChanged &&
      deadlines.some((deadline) => now > deadline);
    const upcoming = deadlines.filter((deadline) => deadline >= now);
    const wakeAt = connected.length > 0 && upcoming.length > 0 ? Math.min(...upcoming) + 1 : null;

    // A dropped or starting tunnel is not missing setup; the address notice covers it.
    const configured =
      clientId !== null &&
      clientSecretHint !== null &&
      webhookSecretHint !== null &&
      installs.length > 0;
    const state: LinearAgentOverallState =
      block !== null
        ? "blocked"
        : !enabled
          ? "off"
          : !configured
            ? "setup-needed"
            : connected.length < installs.length
              ? "needs-reconnect"
              : "ready";

    const status: LinearAgentStatus = {
      state,
      blockedBy: block?.organization ?? null,
      blockedReason: block === null ? null : blockedMessage(block),
      blockedReasonCode: block?.code ?? null,
      enabled,
      publicUrl,
      appUrl,
      publicUrlChanged,
      publicUrlCheck,
      appName,
      clientId,
      clientSecretHint,
      webhookSecretHint,
      webhookUrl:
        publicUrl === null || pathToken === null
          ? null
          : `${publicUrl}/api/hooks/linear-agent/${pathToken}`,
      callbackUrls,
      installs,
      routes,
      projectDefaults,
      resumeStep,
      lastDeliveryAt: lastDeliveryAt as LinearAgentStatus["lastDeliveryAt"],
      webhookMaybeDisabled,
      scopes: LINEAR_AGENT_SCOPES,
      appEvents: LINEAR_AGENT_APP_EVENTS,
      authorizationEvents: LINEAR_AGENT_AUTHORIZATION_EVENTS,
      newAppUrl: LINEAR_AGENT_NEW_APP_URL,
      test,
    };
    return { status, wakeAt };
  });
  const status: LinearAgentService["Service"]["status"] = readStatus.pipe(
    Effect.map((read) => read.status),
  );

  // Driven by store writes and address changes, plus one timer for the next time-based warning.
  const watchStatus: LinearAgentService["Service"]["watchStatus"] = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* store.subscribeChanges;
      // This subscriber's own wake-up: an address change is not a store write, and publishing it
      // to the store would wake every other subscriber too.
      const wake = yield* Queue.sliding<void>(1);
      yield* Effect.forever(
        PubSub.take(subscription).pipe(Effect.andThen(Queue.offer(wake, undefined))),
      ).pipe(Effect.forkScoped);
      // `changes` emits the current value first; only later ones are changes. The first read
      // waits for that value, so a change between the read and the subscription is not lost.
      const subscribed = yield* Deferred.make<void>();
      yield* publicAccess.changes.pipe(
        Stream.runForEach(() =>
          Deferred.isDone(subscribed).pipe(
            Effect.flatMap((done) =>
              done ? Queue.offer(wake, undefined) : Deferred.succeed(subscribed, undefined),
            ),
          ),
        ),
        Effect.ensuring(Deferred.succeed(subscribed, undefined)),
        Effect.forkScoped,
      );
      let wakeAt: number | null = null;
      let first = true;
      const next = Effect.gen(function* () {
        if (first) {
          yield* Deferred.await(subscribed);
        } else {
          const change = Queue.take(wake);
          if (wakeAt === null) {
            yield* change;
          } else {
            const now = yield* Clock.currentTimeMillis;
            yield* change.pipe(Effect.timeoutOption(Duration.millis(Math.max(0, wakeAt - now))));
          }
        }
        first = false;
        const read = yield* readStatus;
        wakeAt = read.wakeAt;
        return read.status;
      });
      return Stream.fromEffectRepeat(next).pipe(Stream.changesWith(statusEquivalence));
    }),
  );
  const watchSessions: LinearAgentService["Service"]["watchSessions"] = Stream.unwrap(
    Effect.gen(function* () {
      const subscription = yield* store.subscribeSessionChanges;
      return Stream.concat(
        Stream.fromEffect(sessions),
        Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => sessions)),
      ).pipe(
        // Only what clients show: an activity stamp alone is not a change for them.
        Stream.changesWith(
          (a, b) =>
            a.length === b.length &&
            a.every(
              (link, index) =>
                link.sessionId === b[index]?.sessionId &&
                link.state === b[index]?.state &&
                link.kind === b[index]?.kind &&
                link.threadId === b[index]?.threadId &&
                link.pipelineRunId === b[index]?.pipelineRunId &&
                link.url === b[index]?.url &&
                link.issueIdentifier === b[index]?.issueIdentifier,
            ),
        ),
      );
    }),
  );

  /** Runs a mutation: policy first, then the change, then wakes subscribers. */
  const mutate = <A, E>(effect: Effect.Effect<A, E>) =>
    allowed().pipe(Effect.andThen(effect), Effect.tap(notifyChanged));
  const mutateStatus = <E>(effect: Effect.Effect<void, E>) =>
    mutate(effect).pipe(Effect.andThen(status));
  /** Undoing setup (revoking tokens, deleting data) stays possible while a policy blocks the agent. */
  const teardownStatus = <E>(effect: Effect.Effect<void, E>) =>
    effect.pipe(Effect.tap(notifyChanged), Effect.andThen(status));

  const saveApp: LinearAgentService["Service"]["saveApp"] = Effect.fn("LinearAgentService.saveApp")(
    function* (input) {
      return yield* mutateStatus(
        Effect.gen(function* () {
          const base = yield* resolveBase;
          if (input.appUrlUpdated === true && Option.isNone(base)) {
            return yield* fail(
              "not-configured",
              "This host has no public address to put in the Linear app. Set one in Public access first.",
            );
          }
          // Made on a write, never on a status read; first, so a secret-store failure saves nothing.
          yield* oauth.pathToken(true);
          const appName = input.appName?.trim();
          if (appName !== undefined)
            yield* store.setConfig(CONFIG.appName, appName === "" ? null : appName);
          const clientId = input.clientId?.trim();
          if (clientId !== undefined)
            yield* store.setConfig(CONFIG.clientId, clientId === "" ? null : clientId);
          // The first address seen with an app is the one it is set up with; after that the user
          // confirms each change, so a plain save never hides one.
          if (Option.isSome(base)) {
            const recorded = (yield* store.getConfig(CONFIG.appUrl)) !== null;
            const hasApp = (yield* store.getConfig(CONFIG.clientId)) !== null;
            if (input.appUrlUpdated === true || (!recorded && hasApp)) {
              yield* store.setConfig(CONFIG.appUrl, base.value);
            }
          }
          const clientSecret = input.clientSecret?.trim();
          if (clientSecret !== undefined && clientSecret !== "") {
            yield* oauth.writeSecret(LinearAgentOAuth.CLIENT_SECRET, clientSecret);
          }
          const webhookSecret = input.webhookSecret?.trim();
          if (webhookSecret !== undefined && webhookSecret !== "") {
            yield* oauth.writeSecret(LinearAgentOAuth.WEBHOOK_SECRET, webhookSecret);
          }
          if ((yield* store.getConfig(CONFIG.enabled)) === null) {
            yield* store.setConfig(CONFIG.enabled, "1");
          }
        }),
      );
    },
  );

  const checkPublicUrl: LinearAgentService["Service"]["checkPublicUrl"] = Effect.fn(
    "LinearAgentService.checkPublicUrl",
  )(function* (_input) {
    yield* allowed();
    // The webhook URL is needed to create the Linear app, before any credentials can be saved.
    const hadToken = Option.isSome(yield* oauth.pathToken(false).pipe(Effect.option));
    yield* oauth.pathToken(true);
    if (!hadToken) yield* notifyChanged;
    // Only the effective address: a client never makes this server fetch an origin it names.
    const target = Option.getOrElse(yield* resolveBase, () => "");
    const startedAt = yield* Clock.currentTimeMillis;
    const checkedAt = isoNow(startedAt) as LinearAgentPublicUrlCheckResult["checkedAt"];
    const result = (
      fields: Pick<
        LinearAgentPublicUrlCheckResult,
        "url" | "ok" | "failure" | "warning" | "latencyMs"
      >,
    ): LinearAgentPublicUrlCheckResult => ({
      ...fields,
      checkedAt,
      message: fields.failure === null ? null : failureMessage(fields.failure),
    });
    const normalized = normalizePublicUrl(target);
    if (!normalized.ok) {
      return {
        ...result({ url: target, ok: false, failure: "invalid", warning: null, latencyMs: null }),
        message: normalized.reason,
      };
    }
    const warning = normalized.insecure ? "http is not encrypted. Linear may refuse it." : null;
    const nonce = NodeCrypto.randomBytes(12).toString("hex");
    const response = yield* HttpClientRequest.get(
      `${normalized.url}${LINEAR_AGENT_PING_PATH}`,
    ).pipe(
      HttpClientRequest.setUrlParam("nonce", nonce),
      httpClient.execute,
      Effect.flatMap((res) => {
        // A redirect (not followed) or an error page is something other than this server.
        if (res.status !== 200) return Effect.succeed(null);
        let size = 0;
        return res.stream.pipe(
          Stream.takeUntil((chunk) => (size += chunk.length) > PING_MAX_BYTES),
          Stream.runCollect,
          Effect.map((chunks) =>
            size > PING_MAX_BYTES ? null : Buffer.concat(Array.from(chunks)).toString("utf8"),
          ),
          Effect.orElseSucceed(() => null),
        );
      }),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.timeout(PING_TIMEOUT),
      Effect.result,
    );
    const finishedAt = yield* Clock.currentTimeMillis;
    const latencyMs = Math.max(0, finishedAt - startedAt);
    const checked =
      response._tag === "Failure"
        ? result({
            url: normalized.url,
            ok: false,
            failure: classifyFailure(response.failure),
            warning,
            latencyMs: null,
          })
        : response.success !== null &&
            Option.exists(decodePing(response.success), (body) => body.proof === pingProof(nonce))
          ? result({ url: normalized.url, ok: true, failure: null, warning, latencyMs })
          : result({ url: normalized.url, ok: false, failure: "other-host", warning, latencyMs });
    // The address may have changed while the check ran; a check of the old one is not kept.
    if (Option.getOrNull(yield* resolveBase) === normalized.url) {
      yield* store.setConfig(CONFIG.publicUrlCheck, encodeCheck(checked));
    }
    return checked;
  });

  const startInstall: LinearAgentService["Service"]["startInstall"] = Effect.fn(
    "LinearAgentService.startInstall",
  )(function* (input) {
    yield* allowed();
    if (input.returnTo !== undefined) {
      const protocol = Option.getOrNull(
        Option.liftThrowable((value: string) => new URL(value).protocol)(input.returnTo),
      );
      if (protocol !== "http:" && protocol !== "https:") {
        return yield* fail("invalid-input", "The return address is not a web address.");
      }
    }
    const started = yield* oauth.authorizeUrl({
      callback: input.callback,
      returnTo: input.returnTo,
    });
    return {
      authorizeUrl: started.url,
      expiresAt: isoNow(started.expiresAt) as LinearAgentStartInstallResult["expiresAt"],
    };
  });

  const disconnect = Effect.fn("LinearAgentService.disconnect")(function* (organizationId: string) {
    yield* oauth.revoke(organizationId);
    const rows = yield* store.listSessions({ organizationId, limit: 1_000 });
    const now = isoNow(yield* Clock.currentTimeMillis);
    for (const row of rows) {
      yield* store.dropOutbox(row.sessionId);
      if (row.state === "working" || row.state === "awaiting-input") {
        yield* store.updateSession(row.sessionId, { state: "ended", pending: [] }, now);
      }
    }
    yield* store.deleteInstall(organizationId);
    yield* store.deleteRoutes(organizationId);
    yield* store.deleteProjectDefaults(organizationId);
  });

  const disconnectWorkspace: LinearAgentService["Service"]["disconnectWorkspace"] = Effect.fn(
    "LinearAgentService.disconnectWorkspace",
  )(function* (organizationId) {
    return yield* teardownStatus(disconnect(organizationId));
  });

  const remove: LinearAgentService["Service"]["remove"] = teardownStatus(
    Effect.gen(function* () {
      for (const install of yield* store.listInstalls) yield* disconnect(install.organizationId);
      yield* oauth.removeSecret(LinearAgentOAuth.CLIENT_SECRET);
      yield* oauth.removeSecret(LinearAgentOAuth.WEBHOOK_SECRET);
      yield* oauth.removeSecret(LinearAgentOAuth.PATH_TOKEN);
      for (const key of Object.values(CONFIG)) yield* store.setConfig(key, null);
      yield* store.setConfig("test_progress", null);
    }),
  ).pipe(Effect.withSpan("LinearAgentService.remove"));

  const setEnabled: LinearAgentService["Service"]["setEnabled"] = Effect.fn(
    "LinearAgentService.setEnabled",
  )(function* (enabled) {
    return yield* mutateStatus(store.setConfig(CONFIG.enabled, enabled ? "1" : "0"));
  });

  const apiFailure = (error: LinearAgentApiError | LinearAgentError) =>
    error._tag === "LinearAgentError"
      ? error
      : fail(
          error.reason === "unauthenticated" ? "needs-reconnect" : "linear-failed",
          error.message,
        );

  const requireInstall = Effect.fn("LinearAgentService.requireInstall")(function* (
    organizationId: string,
  ) {
    const install = yield* store.getInstall(organizationId);
    if (install === null) return yield* fail("not-found", "That workspace is not connected.");
    return install;
  });

  const listTeams: LinearAgentService["Service"]["listTeams"] = Effect.fn(
    "LinearAgentService.listTeams",
  )(function* (organizationId) {
    yield* allowed();
    yield* requireInstall(organizationId);
    const teams = yield* oauth
      .withAccessToken(organizationId, (token) => api.teams(token))
      .pipe(Effect.mapError(apiFailure));
    return { teams };
  });

  const saveRoute: LinearAgentService["Service"]["saveRoute"] = Effect.fn(
    "LinearAgentService.saveRoute",
  )(function* ({ route }) {
    return yield* mutateStatus(
      Effect.gen(function* () {
        yield* requireInstall(route.organizationId);
        const existing = yield* store.getRoute(route.organizationId, route.teamId);
        const accessRemoved = existing?.accessRemoved ?? false;
        yield* store.upsertRoute({
          ...route,
          enabled: accessRemoved ? false : route.enabled,
          accessRemoved,
          // A client that predates the switch leaves it out; the stored value stays.
          mirrorLinkedThreads: route.mirrorLinkedThreads ?? existing?.mirrorLinkedThreads ?? true,
        });
      }),
    );
  });

  const listProjects: LinearAgentService["Service"]["listProjects"] = Effect.fn(
    "LinearAgentService.listProjects",
  )(function* ({ organizationId, search }) {
    yield* allowed();
    yield* requireInstall(organizationId);
    const projects = yield* oauth
      .withAccessToken(organizationId, (token) => api.projects(token, { search }))
      .pipe(Effect.mapError(apiFailure));
    return { projects };
  });

  const saveProjectDefault: LinearAgentService["Service"]["saveProjectDefault"] = Effect.fn(
    "LinearAgentService.saveProjectDefault",
  )(function* (input) {
    return yield* mutateStatus(
      Effect.gen(function* () {
        yield* requireInstall(input.organizationId);
        if (input.defaultPipelineId === null) {
          yield* store.deleteProjectDefault(input.organizationId, input.linearProjectId);
          return;
        }
        yield* store.upsertProjectDefault({
          organizationId: input.organizationId,
          linearProjectId: input.linearProjectId,
          linearProjectName: input.linearProjectName,
          defaultPipelineId: input.defaultPipelineId,
        });
      }),
    );
  });

  const startTest: LinearAgentService["Service"]["startTest"] = Effect.fn(
    "LinearAgentService.startTest",
  )(function* (input) {
    return yield* mutateStatus(
      Effect.gen(function* () {
        yield* requireInstall(input.organizationId);
        const base = Option.getOrNull(yield* resolveBase);
        if (base === null) {
          return yield* fail(
            "not-configured",
            "This host has no public address, so Linear cannot send the test. Set one in Public access first.",
          );
        }
        const appUrl = yield* store.getConfig(CONFIG.appUrl);
        if (appUrl !== null && appUrl !== base) {
          return yield* fail(
            "not-configured",
            "The public address changed. Put the new URLs in the Linear app and confirm it before testing.",
          );
        }
        const now = yield* Clock.currentTimeMillis;
        yield* armTestProgress(store, null);
        yield* store.setConfig(CONFIG.testStartedAt, String(now));
        const identifier = input.issueIdentifier?.trim();
        if (identifier === undefined || identifier === "") return;
        const started = yield* oauth
          .withAccessToken(input.organizationId, (token) =>
            Effect.gen(function* () {
              const issue = yield* api.issue(token, identifier);
              if (issue === null) {
                return yield* fail("not-found", `Linear has no issue ${identifier}.`);
              }
              const route = yield* store.getRoute(input.organizationId, issue.team.id);
              if (route === null || !route.enabled || route.accessRemoved) {
                return yield* fail(
                  "invalid-input",
                  `Team ${issue.team.key} is not enabled for the agent.`,
                );
              }
              return yield* api.createSessionOnIssue(token, issue.id);
            }),
          )
          .pipe(Effect.mapError(apiFailure), Effect.result);
        if (started._tag === "Failure") {
          yield* patchTestProgress(store, null, { error: started.failure.message });
        } else {
          yield* patchTestProgress(store, started.success, {}, true);
        }
      }),
    );
  });

  const listSessionRows: LinearAgentService["Service"]["listSessionRows"] = Effect.fn(
    "LinearAgentService.listSessionRows",
  )(function* (input) {
    yield* allowed();
    return yield* store.listSessions({
      ...(input.activeOnly === true ? { activeOnly: true } : {}),
      limit: input.limit ?? 50,
    });
  });

  const resolveSession = Effect.fn("LinearAgentService.resolveSession")(function* (input: {
    readonly sessionId?: string | undefined;
    readonly threadId?: string | undefined;
  }) {
    const row =
      input.sessionId !== undefined
        ? yield* store.getSession(input.sessionId)
        : input.threadId !== undefined
          ? yield* store.findByThread(input.threadId)
          : null;
    if (row === null) return yield* fail("not-found", "No such Linear agent session.");
    return row;
  });

  const inspectSession: LinearAgentService["Service"]["inspectSession"] = Effect.fn(
    "LinearAgentService.inspectSession",
  )(function* (input) {
    yield* allowed();
    const session = yield* resolveSession(input);
    return { session, unsent: yield* store.pendingOutboxCount(session.sessionId) };
  });

  const postActivity: LinearAgentService["Service"]["postActivity"] = Effect.fn(
    "LinearAgentService.postActivity",
  )(function* (input) {
    yield* allowed();
    const session = yield* resolveSession(input);
    if (session.state !== "working" && session.state !== "awaiting-input") {
      return yield* fail("invalid-input", "This Linear agent session has ended.");
    }
    return yield* outbox.activity(
      session.sessionId,
      input.type === "thought" ? thoughtActivity(input.body) : responseActivity(input.body),
    );
  });

  const recordDelivery: LinearAgentService["Service"]["recordDelivery"] = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    yield* store.setConfig(CONFIG.lastDeliveryAt, isoNow(now));
    yield* patchTestProgress(store, null, { webhookReceived: true, signatureOk: true });
  });

  return LinearAgentService.of({
    blocked,
    status,
    watchStatus,
    watchSessions,
    sessions,
    saveApp,
    checkPublicUrl,
    startInstall,
    disconnectWorkspace,
    remove,
    setEnabled,
    listTeams,
    saveRoute,
    listProjects,
    saveProjectDefault,
    startTest,
    listSessionRows,
    inspectSession,
    postActivity,
    recordDelivery,
    notifyChanged,
  });
});

export const layer = Layer.effect(LinearAgentService, make);

const refuse = Effect.fn("LinearAgentService.disabled")(function* () {
  return yield* fail("unavailable", "The Linear agent is not running here.");
});

/** For hosts and tests that serve the RPC surface without the agent. */
export const layerDisabled = Layer.succeed(
  LinearAgentService,
  LinearAgentService.of({
    blocked: Effect.succeed(null),
    status: Effect.die("The Linear agent is not running here."),
    watchStatus: Stream.empty,
    watchSessions: Stream.empty,
    sessions: Effect.succeed([]),
    saveApp: refuse,
    checkPublicUrl: refuse,
    startInstall: refuse,
    disconnectWorkspace: refuse,
    remove: refuse(),
    setEnabled: refuse,
    listTeams: refuse,
    saveRoute: refuse,
    listProjects: refuse,
    saveProjectDefault: refuse,
    startTest: refuse,
    listSessionRows: refuse,
    inspectSession: refuse,
    postActivity: refuse,
    recordDelivery: Effect.void,
    notifyChanged: Effect.void,
  }),
);
