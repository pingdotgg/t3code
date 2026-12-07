// Pushes thread alerts from this server straight to subscribed browsers over Web Push, so a
// phone hears about a thread with T3 closed, without any relay or third-party account.
// Subscriptions, the last alert per thread and alerts still being delivered are plain rows,
// kept out of the numbered migrations so upstream's numbering never collides.
import {
  isListedThreadLineage,
  isPushServiceEndpoint,
  type EnvironmentId,
  type Project,
  type ThreadId,
  type WebPushMessage,
  WebPushError,
  WebPushNotificationKind,
  type WebPushPublicKey,
  type WebPushSubscribeInput,
  type WebPushSubscriptionList,
  type WebPushUnsubscribeInput,
} from "@t3tools/contracts";
import type { SubagentRequestAwareness } from "@t3tools/shared/agentAwareness";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import { threadNotificationTag } from "@t3tools/shared/threadNotificationTag";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- A synchronous digest names the push topic.
import * as NodeCrypto from "node:crypto";
import * as Cause from "effect/Cause";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { FetchHttpClient, HttpBody, HttpClient } from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  makeAgentAwarenessPublishWorker,
  resolveAgentAwarenessRelayPublishSnapshot,
  shouldPublishAgentAwarenessEvent,
} from "../relay/AgentAwarenessRelay.ts";
import { makeSubagentRequestTracker } from "../relay/subagentRequestTracker.ts";
import { forkParked } from "../serverActivation.ts";
import {
  encryptWebPushPayload,
  vapidAuthorization,
  vapidKeyPairFromPrivateKey,
  WEB_PUSH_MAX_PLAINTEXT_BYTES,
} from "./WebPushCrypto.ts";

const WEB_PUSH_VAPID_PRIVATE_KEY_SECRET = "web-push-vapid-private-key";
/** The server owner's contact for push services, a `mailto:` or `https:` URL (RFC 8292). */
const VAPID_SUBJECT_ENV = "T3CODE_WEB_PUSH_SUBJECT";
/** Bounds the devices one server pushes to, so a client cannot grow the table without end. */
const MAX_WEB_PUSH_SUBSCRIPTIONS = 32;
/** How long a push service keeps an alert for an offline device; older alerts are not resent either. */
const PUSH_TTL_SECONDS = 24 * 60 * 60;
const DELIVERY_TIMEOUT = "10 seconds";
const DELIVERY_CONCURRENCY = 8;
const RETRY_FIRST_DELAY_MS = 5_000;
const RETRY_MAX_DELAY_MS = 10 * 60_000;
/** A push service still failing this long after an alert was queued gets no more tries for it. */
const RETRY_WINDOW_MS = 60 * 60_000;
/** Matches the relay: a run can end moments before its continuation starts. */
const COMPLETION_CONFIRM_DELAY = "5 seconds";
const TITLE_MAX_LENGTH = 120;
const ERROR_TEXT_MAX_LENGTH = 200;

interface ThreadPush {
  readonly kind: WebPushNotificationKind;
  /** Changes once per new wait or finished run; a push goes out once per identity. */
  readonly identity: string;
  readonly title: string;
}

/**
 * The alert a thread's awareness state announces, worded like the web app's in-page ones.
 * Finished runs from before `startedAt` stay silent, so an old thread touched after a restart
 * does not alert again.
 */
function resolveThreadPush(input: {
  readonly phase: string | null;
  readonly subagentWait: SubagentRequestAwareness | null;
  readonly thread: Pick<
    AgentAwarenessThread,
    "pendingRuntimeRequest" | "latestRunId" | "latestRunCompletedAt" | "updatedAt"
  >;
  readonly startedAt: number;
}): ThreadPush | null {
  const { phase, thread } = input;
  const requestId =
    input.subagentWait?.requestId ??
    thread.pendingRuntimeRequest?.id ??
    DateTime.formatIso(thread.updatedAt);
  switch (phase) {
    case "waiting_for_approval":
      return { kind: "input", identity: `approval:${requestId}`, title: "Approval needed" };
    case "waiting_for_input":
      return { kind: "input", identity: `input:${requestId}`, title: "Input needed" };
    case "completed":
    case "failed": {
      const endedAt = thread.latestRunCompletedAt ?? thread.updatedAt;
      if (DateTime.toEpochMillis(endedAt) <= input.startedAt) return null;
      return {
        kind: "completion",
        identity: `${phase}:${thread.latestRunId ?? ""}:${DateTime.formatIso(endedAt)}`,
        title: phase === "completed" ? "Thread completed" : "Thread failed",
      };
    }
    default:
      return null;
  }
}

const truncate = (text: string, length: number) => {
  const points = Array.from(text);
  return points.length <= length ? text : `${points.slice(0, length - 1).join("")}…`;
};

export class WebPush extends Context.Service<
  WebPush,
  {
    readonly getPublicKey: Effect.Effect<WebPushPublicKey, WebPushError>;
    /** Subscribing an endpoint again replaces its keys, label and kinds. */
    readonly subscribe: (input: WebPushSubscribeInput) => Effect.Effect<{}, WebPushError>;
    readonly unsubscribe: (input: WebPushUnsubscribeInput) => Effect.Effect<{}, WebPushError>;
    readonly list: Effect.Effect<WebPushSubscriptionList, WebPushError>;
    /** Waits until queued thread evaluations and deliveries are done. */
    readonly drain: Effect.Effect<void>;
  }
>()("t3/webPush/WebPush") {}

const SubscriptionRow = Schema.Struct({
  endpoint: Schema.String,
  p256dh: Schema.String,
  auth: Schema.String,
  label: Schema.String,
  kinds: Schema.String,
  createdAt: Schema.String,
  lastSuccessAt: Schema.NullOr(Schema.String),
  lastErrorAt: Schema.NullOr(Schema.String),
  lastError: Schema.NullOr(Schema.String),
});
const decodeSubscriptionRows = Schema.decodeUnknownEffect(Schema.Array(SubscriptionRow));
const decodeKinds = Schema.decodeUnknownOption(WebPushNotificationKind);
const parseKinds = (kinds: string) =>
  kinds.split(",").flatMap((kind) => Option.toArray(decodeKinds(kind)));

const OutboxRow = Schema.Struct({
  outboxId: Schema.Number,
  threadId: Schema.String,
  kind: WebPushNotificationKind,
  message: Schema.String,
  createdAt: Schema.String,
});
const decodeOutboxRows = Schema.decodeUnknownEffect(Schema.Array(OutboxRow));

const ThreadRow = Schema.Struct({ threadId: Schema.String, identity: Schema.String });
const decodeThreadRows = Schema.decodeUnknownEffect(Schema.Array(ThreadRow));

const DeliveryRow = Schema.Struct({
  endpoint: Schema.String,
  attempts: Schema.Number,
  retryAt: Schema.NullOr(Schema.Number),
  done: Schema.Number,
});
const decodeDeliveryRows = Schema.decodeUnknownEffect(Schema.Array(DeliveryRow));

/** What one send leaves to do: nothing, or another try once the push service may answer. */
type SendOutcome =
  | { readonly _tag: "Done" }
  | { readonly _tag: "Retry"; readonly error: string; readonly retryAfterMs: number | null };
const done: SendOutcome = { _tag: "Done" };

// Retry-After is either delay-seconds or an HTTP date (RFC 9110 §10.2.3).
const retryAfterMs = (value: string | undefined, nowMs: number) => {
  if (value === undefined) return null;
  const trimmed = value.trim();
  const ms = /^\d+$/.test(trimmed) ? Number(trimmed) * 1000 : Date.parse(trimmed) - nowMs;
  return Number.isFinite(ms) && ms > 0 ? ms : null;
};

const encodeMessage = (message: WebPushMessage) => JSON.stringify(message);
const isWebPushError = Schema.is(WebPushError);

const endpointHost = (endpoint: string) => {
  try {
    return new URL(endpoint).host;
  } catch {
    return "invalid endpoint";
  }
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const httpClient = HttpClient.withScope(yield* HttpClient.HttpClient);
  const startedAt = (yield* DateTime.now).epochMilliseconds;
  const scope = yield* Effect.scope;
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const fail = (operation: string) => (cause: unknown) => new WebPushError({ operation, cause });
  const configuredSubject = yield* Config.String(VAPID_SUBJECT_ENV).pipe(Config.option);
  const vapidSubject = Option.filter(configuredSubject, (subject) =>
    /^(?:mailto:|https:\/\/)\S+$/.test(subject.trim()),
  ).pipe(
    Option.map((subject) => subject.trim()),
    Option.getOrUndefined,
  );
  if (Option.isSome(configuredSubject) && vapidSubject === undefined) {
    yield* Effect.logError(`${VAPID_SUBJECT_ENV} must be a mailto: or https: URL; it is left out`);
  }

  yield* Effect.all([
    sql`CREATE TABLE IF NOT EXISTS web_push_subscriptions (
      endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, label TEXT NOT NULL,
      kinds TEXT NOT NULL, created_at TEXT NOT NULL, last_success_at TEXT,
      last_error_at TEXT, last_error TEXT
    )`,
    // The last alert pushed per thread, so a restart does not repeat a wait already announced.
    sql`CREATE TABLE IF NOT EXISTS web_push_threads (
      thread_id TEXT PRIMARY KEY, identity TEXT NOT NULL, pushed_at TEXT NOT NULL
    )`,
    // Alerts written before delivery starts, so a restart mid-delivery sends them again.
    sql`CREATE TABLE IF NOT EXISTS web_push_outbox (
      outbox_id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL, kind TEXT NOT NULL,
      message TEXT NOT NULL, created_at TEXT NOT NULL
    )`,
    // Each alert's devices and how far each got, so a retry or a restart sends only to the
    // devices still owed it.
    sql`CREATE TABLE IF NOT EXISTS web_push_deliveries (
      outbox_id INTEGER NOT NULL, endpoint TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER, done INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (outbox_id, endpoint)
    )`,
  ]).pipe(Effect.mapError(fail("create the tables for")));

  const keys = yield* Effect.suspend(() =>
    secrets.getOrCreateRandom(WEB_PUSH_VAPID_PRIVATE_KEY_SECRET, 32),
  ).pipe(
    Effect.flatMap((privateKey) =>
      Effect.try({
        try: () => vapidKeyPairFromPrivateKey(privateKey),
        catch: fail("read the server key for"),
      }),
    ),
    Effect.mapError(fail("read the server key for")),
    Effect.cached,
  );

  const selectSubscriptions = sql`
    SELECT endpoint, p256dh, auth, label, kinds, created_at AS "createdAt",
      last_success_at AS "lastSuccessAt", last_error_at AS "lastErrorAt", last_error AS "lastError"
    FROM web_push_subscriptions ORDER BY created_at, endpoint
  `.pipe(Effect.flatMap(decodeSubscriptionRows));

  // Thread events skip all work while no device is subscribed.
  let subscriptionCount = (yield* selectSubscriptions.pipe(
    Effect.mapError(fail("read the subscriptions for")),
  )).length;
  const refreshSubscriptionCount = sql<{
    readonly count: number;
  }>`SELECT COUNT(*) AS count FROM web_push_subscriptions`.pipe(
    Effect.map(([row]) => {
      subscriptionCount = row?.count ?? 0;
    }),
  );
  const lastPushed = new Map(
    (yield* sql`SELECT thread_id AS "threadId", identity FROM web_push_threads`.pipe(
      Effect.flatMap(decodeThreadRows),
      Effect.mapError(fail("read the pushed alerts for")),
    )).map((row) => [row.threadId as ThreadId, row.identity]),
  );

  const getPublicKey = keys.pipe(
    Effect.map((pair) => ({ publicKey: pair.publicKey.toString("base64url") })),
    Effect.withSpan("WebPush.getPublicKey"),
  );

  const subscribe = Effect.fn("WebPush.subscribe")(
    function* (input: WebPushSubscribeInput) {
      const createdAt = yield* now;
      const [others] = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM web_push_subscriptions WHERE endpoint != ${input.endpoint}
      `;
      if ((others?.count ?? 0) >= MAX_WEB_PUSH_SUBSCRIPTIONS) {
        return yield* new WebPushError({
          operation: `subscribe more than ${MAX_WEB_PUSH_SUBSCRIPTIONS} devices to`,
          cause: null,
        });
      }
      yield* sql`
        INSERT INTO web_push_subscriptions ${sql.insert({
          endpoint: input.endpoint,
          p256dh: input.keys.p256dh,
          auth: input.keys.auth,
          label: input.label,
          kinds: input.kinds.join(","),
          created_at: createdAt,
        })}
        ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth,
          label = excluded.label, kinds = excluded.kinds, last_error_at = NULL, last_error = NULL
      `;
      yield* refreshSubscriptionCount;
      return {};
    },
    (effect) => sql.withTransaction(effect),
    Effect.mapError((error) => (isWebPushError(error) ? error : fail("subscribe to")(error))),
  );

  const unsubscribe = Effect.fn("WebPush.unsubscribe")(
    function* (input: WebPushUnsubscribeInput) {
      yield* sql`DELETE FROM web_push_subscriptions WHERE endpoint = ${input.endpoint}`;
      yield* refreshSubscriptionCount;
      return {};
    },
    Effect.mapError(fail("unsubscribe from")),
  );

  const list = selectSubscriptions.pipe(
    Effect.map((rows) => ({
      subscriptions: rows.map(({ p256dh: _p256dh, auth: _auth, kinds, ...row }) => ({
        ...row,
        kinds: parseKinds(kinds),
      })),
    })),
    Effect.mapError(fail("list subscriptions for")),
    Effect.withSpan("WebPush.list"),
  );

  const recordSuccess = (endpoint: string) =>
    now.pipe(
      Effect.flatMap(
        (at) =>
          sql`UPDATE web_push_subscriptions SET last_success_at = ${at} WHERE endpoint = ${endpoint}`,
      ),
    );
  const recordFailure = (endpoint: string, error: string) =>
    now.pipe(
      Effect.flatMap(
        (at) => sql`
          UPDATE web_push_subscriptions SET last_error_at = ${at}, last_error = ${truncate(error, ERROR_TEXT_MAX_LENGTH)}
          WHERE endpoint = ${endpoint}
        `,
      ),
    );

  const sendOne = Effect.fnUntraced(function* (
    subscription: typeof SubscriptionRow.Type,
    alert: {
      readonly threadId: string;
      readonly kind: WebPushNotificationKind;
      readonly message: string;
    },
  ) {
    const host = endpointHost(subscription.endpoint);
    // Rows saved before subscriptions were limited to the push services are never posted to.
    if (!isPushServiceEndpoint(subscription.endpoint)) {
      yield* Effect.logWarning("web push skipped; the endpoint is not a browser push service", {
        host,
      });
      yield* recordFailure(subscription.endpoint, "Not a browser push service.");
      return done;
    }
    const pair = yield* keys;
    const nowMs = (yield* DateTime.now).epochMilliseconds;
    const nowSeconds = Math.floor(nowMs / 1_000);
    const prepared = yield* Effect.try({
      try: () => ({
        body: encryptWebPushPayload({
          plaintext: Buffer.from(alert.message),
          userAgentPublicKey: Buffer.from(subscription.p256dh, "base64url"),
          authSecret: Buffer.from(subscription.auth, "base64url"),
        }),
        authorization: vapidAuthorization({
          keys: pair,
          endpoint: subscription.endpoint,
          subject: vapidSubject,
          nowSeconds,
        }),
      }),
      catch: fail("encrypt an alert for"),
    }).pipe(Effect.option);
    if (Option.isNone(prepared)) {
      yield* Effect.logWarning("web push skipped; the subscription's keys are unusable", { host });
      yield* recordFailure(subscription.endpoint, "The browser's encryption keys are unusable.");
      return done;
    }
    const response = yield* httpClient
      .post(subscription.endpoint, {
        body: HttpBody.uint8Array(prepared.value.body, "application/octet-stream"),
        headers: {
          authorization: prepared.value.authorization,
          "content-encoding": "aes128gcm",
          ttl: String(PUSH_TTL_SECONDS),
          urgency: alert.kind === "input" ? "high" : "normal",
          // A newer alert for the thread replaces one the device has not fetched yet.
          topic: NodeCrypto.createHash("sha256")
            .update(alert.threadId)
            .digest("base64url")
            .slice(0, 32),
        },
      })
      .pipe(
        Effect.flatMap((res) =>
          res.status >= 200 && res.status < 300
            ? Effect.succeed({ status: res.status, text: "", retryAfter: undefined })
            : res.text.pipe(
                Effect.orElseSucceed(() => ""),
                Effect.map((text) => ({
                  status: res.status,
                  text,
                  retryAfter: res.headers["retry-after"],
                })),
              ),
        ),
        Effect.scoped,
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        // Endpoints are capability URLs; keep them out of spans.
        Effect.withTracerEnabled(false),
        Effect.timeoutOption(DELIVERY_TIMEOUT),
        Effect.result,
      );
    if (response._tag === "Failure") {
      yield* Effect.logWarning("web push delivery failed", {
        host,
        cause: String(response.failure),
      });
      const error = `Unreachable: ${String(response.failure)}`;
      yield* recordFailure(subscription.endpoint, error);
      return { _tag: "Retry", error, retryAfterMs: null } satisfies SendOutcome;
    }
    if (Option.isNone(response.success)) {
      yield* Effect.logWarning("web push delivery timed out", { host, timeout: DELIVERY_TIMEOUT });
      const error = `No answer within ${DELIVERY_TIMEOUT}.`;
      yield* recordFailure(subscription.endpoint, error);
      return { _tag: "Retry", error, retryAfterMs: null } satisfies SendOutcome;
    }
    const { status, text, retryAfter } = response.success.value;
    if (status >= 200 && status < 300) {
      yield* recordSuccess(subscription.endpoint);
      return done;
    }
    if (status === 404 || status === 410) {
      // The browser dropped the subscription; it never comes back.
      yield* Effect.logInfo("web push subscription expired; removing it", { host, status });
      yield* sql`DELETE FROM web_push_subscriptions WHERE endpoint = ${subscription.endpoint}`;
      yield* refreshSubscriptionCount;
      return done;
    }
    yield* Effect.logWarning("web push service rejected a delivery", {
      host,
      status,
      reason: truncate(text, ERROR_TEXT_MAX_LENGTH),
    });
    const error = `HTTP ${status}: ${text}`.trim();
    yield* recordFailure(subscription.endpoint, error);
    // Too many requests and server errors pass; any other refusal repeats on every try.
    return status === 429 || status >= 500
      ? ({ _tag: "Retry", error, retryAfterMs: retryAfterMs(retryAfter, nowMs) } as const)
      : done;
  });

  let enqueueDelivery: (outboxId: number) => Effect.Effect<void> = () => Effect.void;
  // One timer per alert waiting on a retry; the pass it starts schedules the next.
  const retryTimers = new Set<number>();
  const scheduleRetry = (outboxId: number, delayMs: number) => {
    if (retryTimers.has(outboxId)) return Effect.void;
    retryTimers.add(outboxId);
    return Effect.sleep(Duration.millis(Math.max(0, delayMs))).pipe(
      Effect.andThen(Effect.sync(() => retryTimers.delete(outboxId))),
      Effect.andThen(Effect.suspend(() => enqueueDelivery(outboxId))),
      Effect.forkIn(scope),
      Effect.asVoid,
    );
  };

  const deliver = Effect.fnUntraced(function* (outboxId: number) {
    const [alert] = yield* sql`
      SELECT outbox_id AS "outboxId", thread_id AS "threadId", kind, message,
        created_at AS "createdAt"
      FROM web_push_outbox WHERE outbox_id = ${outboxId}
    `.pipe(Effect.flatMap(decodeOutboxRows));
    if (alert === undefined) return;
    const selectDeliveries = sql`
      SELECT endpoint, attempts, retry_at AS "retryAt", done FROM web_push_deliveries
      WHERE outbox_id = ${outboxId}
    `.pipe(Effect.flatMap(decodeDeliveryRows));
    const subscriptions = new Map(
      (yield* selectSubscriptions).map((subscription) => [subscription.endpoint, subscription]),
    );
    let rows = yield* selectDeliveries;
    // The first pass fixes the devices the alert is for.
    if (rows.length === 0) {
      const targets = [...subscriptions.values()].filter((subscription) =>
        parseKinds(subscription.kinds).includes(alert.kind),
      );
      yield* Effect.forEach(
        targets,
        (subscription) => sql`
          INSERT OR IGNORE INTO web_push_deliveries ${sql.insert({
            outbox_id: outboxId,
            endpoint: subscription.endpoint,
          })}
        `,
        { discard: true },
      );
      rows = yield* selectDeliveries;
    }
    const nowMs = (yield* DateTime.now).epochMilliseconds;
    const createdAtMs = Date.parse(alert.createdAt);
    const markDone = (endpoint: string) => sql`
      UPDATE web_push_deliveries SET done = 1 WHERE outbox_id = ${outboxId} AND endpoint = ${endpoint}
    `;
    const due = rows.filter((row) => row.done === 0 && (row.retryAt ?? 0) <= nowMs);
    yield* Effect.forEach(
      due,
      (row) =>
        Effect.gen(function* () {
          const subscription = subscriptions.get(row.endpoint);
          if (subscription === undefined) return yield* markDone(row.endpoint);
          const outcome = yield* sendOne(subscription, alert);
          if (outcome._tag === "Done") return yield* markDone(row.endpoint);
          const attempts = row.attempts + 1;
          const delayMs = Math.max(
            Math.min(RETRY_FIRST_DELAY_MS * 2 ** (attempts - 1), RETRY_MAX_DELAY_MS),
            outcome.retryAfterMs ?? 0,
          );
          if (nowMs + delayMs - createdAtMs > RETRY_WINDOW_MS) {
            yield* Effect.logWarning("web push gave up on a delivery", {
              host: endpointHost(row.endpoint),
              attempts,
            });
            yield* recordFailure(row.endpoint, `Gave up after ${attempts} tries. ${outcome.error}`);
            return yield* markDone(row.endpoint);
          }
          yield* sql`
            UPDATE web_push_deliveries SET attempts = ${attempts}, retry_at = ${nowMs + delayMs}
            WHERE outbox_id = ${outboxId} AND endpoint = ${row.endpoint}
          `;
        }),
      { concurrency: DELIVERY_CONCURRENCY, discard: true },
    );
    const [next] = yield* sql<{ readonly retryAt: number | null }>`
      SELECT MIN(retry_at) AS "retryAt" FROM web_push_deliveries
      WHERE outbox_id = ${outboxId} AND done = 0
    `;
    if (next?.retryAt == null) {
      yield* sql`DELETE FROM web_push_deliveries WHERE outbox_id = ${outboxId}`;
      yield* sql`DELETE FROM web_push_outbox WHERE outbox_id = ${outboxId}`;
      return;
    }
    yield* scheduleRetry(outboxId, next.retryAt - nowMs);
  });

  const deliveries = yield* makeDrainableWorker((outboxId: number) =>
    deliver(outboxId).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("web push delivery failed", {
              outboxId,
              cause: Cause.pretty(cause),
            }),
      ),
      Effect.withSpan("WebPush.deliver"),
    ),
  );
  enqueueDelivery = deliveries.enqueue;

  const readAwarenessThread = (threadId: ThreadId) =>
    threads
      .getAgentAwarenessSnapshot(threadId)
      .pipe(Effect.map((snapshot) => snapshot.threads[0] ?? null));

  // Completions wait for a second look, by the identity they will push.
  const confirming = new Map<ThreadId, string>();
  let enqueueEvaluation: (threadId: ThreadId) => Effect.Effect<void> = () => Effect.void;
  const subagentRequests = makeSubagentRequestTracker({
    readAwarenessThread,
    enqueueTopLevel: (threadId) => enqueueEvaluation(threadId),
  });

  const queueAlert = Effect.fnUntraced(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly thread: AgentAwarenessThread;
    readonly push: ThreadPush;
  }) {
    const { environmentId, thread, push } = input;
    const message: WebPushMessage = {
      version: 1,
      kind: push.kind,
      environmentId,
      threadId: thread.id,
      title: push.title,
      body: truncate(thread.title, TITLE_MAX_LENGTH),
      path: `/${encodeURIComponent(environmentId)}/${encodeURIComponent(thread.id)}`,
      tag: threadNotificationTag(environmentId, thread.id),
    };
    const encoded = encodeMessage(message);
    if (Buffer.byteLength(encoded) > WEB_PUSH_MAX_PLAINTEXT_BYTES) {
      return yield* Effect.die(new Error("A web push message outgrew one record."));
    }
    const createdAt = yield* now;
    const outboxId = yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          INSERT INTO web_push_threads ${sql.insert({
            thread_id: thread.id,
            identity: push.identity,
            pushed_at: createdAt,
          })}
          ON CONFLICT(thread_id) DO UPDATE SET identity = excluded.identity,
            pushed_at = excluded.pushed_at
        `;
        const [row] = yield* sql<{ readonly outboxId: number }>`
          INSERT INTO web_push_outbox ${sql.insert({
            thread_id: thread.id,
            kind: push.kind,
            message: encoded,
            created_at: createdAt,
          })}
          RETURNING outbox_id AS "outboxId"
        `;
        return row?.outboxId;
      }),
    );
    lastPushed.set(thread.id, push.identity);
    if (outboxId !== undefined) yield* deliveries.enqueue(outboxId);
  });

  const evaluate = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (subscriptionCount === 0) {
      confirming.clear();
      return;
    }
    const thread = yield* readAwarenessThread(threadId);
    yield* subagentRequests.track(threadId, thread);
    if (thread === null || !isListedThreadLineage(thread.lineage)) {
      confirming.delete(threadId);
      return;
    }
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    const live = thread.archivedAt === null ? Option.some(thread) : Option.none();
    const project = Option.isSome(live)
      ? yield* projects.getById(thread.projectId)
      : Option.none<Project>();
    const snapshot = resolveAgentAwarenessRelayPublishSnapshot({
      environmentId,
      thread: live,
      project,
      pendingSubagentRequest: yield* subagentRequests.currentFor(threadId),
    });
    const push = resolveThreadPush({
      phase: snapshot.state?.phase ?? null,
      subagentWait: snapshot.subagentWait,
      thread,
      startedAt,
    });
    if (push === null || lastPushed.get(threadId) === push.identity) {
      confirming.delete(threadId);
      return;
    }
    if (push.kind === "completion" && confirming.get(threadId) !== push.identity) {
      confirming.set(threadId, push.identity);
      yield* Effect.sleep(COMPLETION_CONFIRM_DELAY).pipe(
        Effect.andThen(enqueueEvaluation(threadId)),
        Effect.forkIn(scope),
      );
      return;
    }
    confirming.delete(threadId);
    yield* queueAlert({ environmentId, thread, push });
  });

  const evaluations = yield* makeAgentAwarenessPublishWorker((threadId: ThreadId) =>
    evaluate(threadId).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("web push evaluation failed", {
              threadId,
              cause: Cause.pretty(cause),
            }),
      ),
      Effect.withSpan("WebPush.evaluateThread"),
    ),
  );
  enqueueEvaluation = evaluations.enqueue;

  // Alerts a restart interrupted go out again while a push service would still keep them.
  const resumeOutbox = Effect.gen(function* () {
    const cutoff = DateTime.formatIso(
      DateTime.subtract(yield* DateTime.now, { seconds: PUSH_TTL_SECONDS }),
    );
    yield* sql`DELETE FROM web_push_outbox WHERE created_at < ${cutoff}`;
    yield* sql`
      DELETE FROM web_push_deliveries
      WHERE outbox_id NOT IN (SELECT outbox_id FROM web_push_outbox)
    `;
    const pending = yield* sql<{
      readonly outboxId: number;
    }>`SELECT outbox_id AS "outboxId" FROM web_push_outbox ORDER BY outbox_id`;
    yield* Effect.forEach(pending, (row) => deliveries.enqueue(row.outboxId), { discard: true });
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("web push could not resume undelivered alerts", {
        cause: Cause.pretty(cause),
      }),
    ),
  );

  yield* forkParked(
    resumeOutbox.pipe(
      Effect.andThen(
        Stream.runForEach(threads.streamDomainEvents, (event) => {
          if (event.type === "thread.deleted") {
            lastPushed.delete(event.threadId);
            return sql`DELETE FROM web_push_threads WHERE thread_id = ${event.threadId}`.pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("web push could not forget a deleted thread", {
                  cause: Cause.pretty(cause),
                }),
              ),
            );
          }
          return shouldPublishAgentAwarenessEvent(event)
            ? evaluations.enqueue(event.threadId)
            : Effect.void;
        }),
      ),
    ),
  );

  return WebPush.of({
    getPublicKey,
    subscribe,
    unsubscribe,
    list,
    drain: evaluations.drain.pipe(Effect.andThen(deliveries.drain)),
  });
});

export const layer = Layer.effect(WebPush, make).pipe(Layer.provide(FetchHttpClient.layer));
