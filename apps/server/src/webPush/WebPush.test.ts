// @effect-diagnostics nodeBuiltinImport:off -- The test plays the browser, decrypting with raw ECDH and AES-GCM.
import * as NodeCrypto from "node:crypto";

import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { threadNotificationTag } from "@t3tools/shared/threadNotificationTag";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WebPush from "./WebPush.ts";

const THREAD_ID = ThreadId.make("push-thread");
const PROJECT_ID = ProjectId.make("push-project");
const ENVIRONMENT_ID = EnvironmentId.make("push-environment");
const NOW = "2026-09-04T12:00:00.000Z";

function shell(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Fix the login page",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "running",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: DateTime.makeUnsafe(NOW),
    updatedAt: DateTime.makeUnsafe(NOW),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

const hmac = (key: Uint8Array, ...data: ReadonlyArray<Uint8Array>) => {
  const mac = NodeCrypto.createHmac("sha256", key);
  for (const chunk of data) mac.update(chunk);
  return mac.digest();
};

/** A browser's side of a subscription: its keys, and the decryption RFC 8291 asks of it. */
function makeBrowser(endpoint: string) {
  const ecdh = NodeCrypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = NodeCrypto.randomBytes(16);
  return {
    endpoint,
    keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: auth.toString("base64url") },
    decrypt: (body: Buffer) => {
      const salt = body.subarray(0, 16);
      const keyLength = body[20]!;
      const asPublic = body.subarray(21, 21 + keyLength);
      const record = body.subarray(21 + keyLength);
      const prkKey = hmac(auth, ecdh.computeSecret(asPublic));
      const ikm = hmac(
        prkKey,
        Buffer.from("WebPush: info\0"),
        ecdh.getPublicKey(),
        asPublic,
        Buffer.of(1),
      );
      const prk = hmac(salt, ikm);
      const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0"), Buffer.of(1));
      const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0"), Buffer.of(1));
      const decipher = NodeCrypto.createDecipheriv(
        "aes-128-gcm",
        cek.subarray(0, 16),
        nonce.subarray(0, 12),
      );
      decipher.setAuthTag(record.subarray(-16));
      const plain = Buffer.concat([decipher.update(record.subarray(0, -16)), decipher.final()]);
      assert.strictEqual(plain.at(-1), 2);
      return JSON.parse(plain.subarray(0, -1).toString()) as unknown;
    },
  };
}

interface Delivery {
  readonly endpoint: string;
  readonly headers: Headers;
  readonly body: Buffer;
}

type PushServiceAnswer = number | { readonly status: number; readonly retryAfter: string };

const makeHarness = Effect.fnUntraced(function* (respond: (endpoint: string) => PushServiceAnswer) {
  yield* TestClock.setTime(Date.parse(NOW));
  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  let current = shell();
  const deliveries: Array<Delivery> = [];
  const fetch: typeof globalThis.fetch = Object.assign(
    (
      input: Parameters<typeof globalThis.fetch>[0],
      init?: Parameters<typeof globalThis.fetch>[1],
    ) => {
      const endpoint = String(input);
      deliveries.push({
        endpoint,
        headers: new Headers(init?.headers),
        body: Buffer.from(init?.body as Uint8Array),
      });
      const answer = respond(endpoint);
      return Promise.resolve(
        typeof answer === "number"
          ? new Response(null, { status: answer })
          : new Response(null, {
              status: answer.status,
              headers: { "retry-after": answer.retryAfter },
            }),
      );
    },
    { preconnect: () => {} },
  );
  const project = {
    id: PROJECT_ID,
    title: "Website",
    workspaceRoot: "/workspace",
    defaultModelSelection: null,
    scripts: [],
    createdAt: NOW,
    updatedAt: NOW,
    deletedAt: null,
  };
  const privateKey = NodeCrypto.randomBytes(32);
  const layer = WebPush.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        SqlitePersistence.layerMemory,
        Layer.succeed(FetchHttpClient.Fetch, fetch),
        Layer.mock(ServerSecretStore.ServerSecretStore)({
          getOrCreateRandom: () => Effect.succeed(privateKey),
        }),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(ENVIRONMENT_ID),
        }),
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeedSome(project),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getAgentAwarenessSnapshot: (threadId) =>
            Effect.sync(() => ({ threads: threadId === current.id ? [current] : [] })),
          streamDomainEvents: Stream.fromQueue(events),
        }),
      ),
    ),
  );
  const webPush = Context.get(yield* Layer.build(layer), WebPush.WebPush);
  /** Changes the thread and emits an event that makes listeners read it again. */
  const update = Effect.fnUntraced(function* (overrides: Partial<OrchestrationV2ThreadShell>) {
    current = shell(overrides);
    yield* Queue.offer(events, {
      id: EventId.make(`event:${deliveries.length}:${JSON.stringify(overrides).length}`),
      type: "thread.settled",
      threadId: current.id,
      occurredAt: current.updatedAt,
      payload: current,
    } as OrchestrationV2DomainEvent);
    // The event stream runs in its own fiber; let it hand the thread to the worker.
    yield* Effect.yieldNow;
    yield* webPush.drain;
  });
  return { webPush, update, deliveries };
});

it.effect("pushes each new wait once and a finished run after its confirmation", () =>
  Effect.gen(function* () {
    const phone = makeBrowser("https://fcm.googleapis.com/fcm/send/phone");
    const laptop = makeBrowser("https://updates.push.services.mozilla.com/wpush/v2/laptop");
    const { webPush, update, deliveries } = yield* makeHarness((endpoint) =>
      endpoint === laptop.endpoint ? 410 : 201,
    );
    yield* webPush.subscribe({ ...phone, label: "Phone", kinds: ["input", "completion"] });
    yield* webPush.subscribe({ ...laptop, label: "Laptop", kinds: ["completion"] });

    const waiting = {
      activityRunStatus: "running" as const,
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("request-1"),
        kind: "command" as const,
        createdAt: DateTime.makeUnsafe(NOW),
      },
    };
    yield* update(waiting);
    yield* update({ ...waiting, title: "Fix the login page, renamed" });
    assert.strictEqual(deliveries.length, 1);
    const [approval] = deliveries;
    assert.strictEqual(approval?.endpoint, phone.endpoint);
    assert.strictEqual(approval?.headers.get("urgency"), "high");
    assert.strictEqual(approval?.headers.get("content-encoding"), "aes128gcm");
    assert.strictEqual(approval?.headers.get("ttl"), String(24 * 60 * 60));
    assert.match(approval?.headers.get("topic") ?? "", /^[A-Za-z0-9_-]{32}$/);
    assert.match(approval?.headers.get("authorization") ?? "", /^vapid t=.+, k=.+$/);
    assert.deepStrictEqual(phone.decrypt(approval!.body), {
      version: 1,
      kind: "input",
      environmentId: ENVIRONMENT_ID,
      threadId: THREAD_ID,
      title: "Approval needed",
      body: "Fix the login page",
      path: `/${ENVIRONMENT_ID}/${THREAD_ID}`,
      tag: threadNotificationTag(ENVIRONMENT_ID, THREAD_ID),
    });

    // A run that ends and continues at once never alerts.
    const finished = {
      status: "completed" as const,
      latestRunId: RunId.make("run-1"),
      latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:01.000Z"),
    };
    yield* update(finished);
    yield* update({ status: "running" });
    yield* TestClock.adjust("5 seconds");
    yield* webPush.drain;
    assert.strictEqual(deliveries.length, 1);

    yield* update(finished);
    yield* TestClock.adjust("5 seconds");
    yield* webPush.drain;
    const completions = deliveries.slice(1);
    assert.deepStrictEqual(
      completions.map((delivery) => delivery.endpoint).sort(),
      [phone.endpoint, laptop.endpoint].sort(),
    );
    const toPhone = completions.find((delivery) => delivery.endpoint === phone.endpoint)!;
    assert.strictEqual(toPhone.headers.get("urgency"), "normal");
    assert.strictEqual(
      (phone.decrypt(toPhone.body) as { title: string }).title,
      "Thread completed",
    );

    // The laptop's push service answered 410: its subscription is gone; the phone's records success.
    const { subscriptions } = yield* webPush.list;
    assert.deepStrictEqual(
      subscriptions.map((subscription) => subscription.endpoint),
      [phone.endpoint],
    );
    assert.isNotNull(subscriptions[0]?.lastSuccessAt);
    assert.isNull(subscriptions[0]?.lastError);
  }).pipe(Effect.scoped),
);

it.effect("retries a failing push service and sends each device the alert once", () =>
  Effect.gen(function* () {
    const phone = makeBrowser("https://fcm.googleapis.com/fcm/send/phone");
    const laptop = makeBrowser("https://updates.push.services.mozilla.com/wpush/v2/laptop");
    const tablet = makeBrowser("https://web.push.apple.com/tablet");
    let laptopAnswers = 0;
    const { webPush, update, deliveries } = yield* makeHarness((endpoint) => {
      if (endpoint === laptop.endpoint) return laptopAnswers++ === 0 ? 503 : 201;
      if (endpoint === tablet.endpoint) return { status: 429, retryAfter: "120" };
      return 201;
    });
    for (const [browser, label] of [
      [phone, "Phone"],
      [laptop, "Laptop"],
      [tablet, "Tablet"],
    ] as const) {
      yield* webPush.subscribe({ ...browser, label, kinds: ["input"] });
    }
    const sentTo = (browser: { readonly endpoint: string }) =>
      deliveries.filter((delivery) => delivery.endpoint === browser.endpoint).length;
    const passTime = Effect.fnUntraced(function* (duration: Duration.Input) {
      yield* TestClock.adjust(duration);
      yield* Effect.yieldNow;
      yield* webPush.drain;
    });

    yield* update({
      activityRunStatus: "running",
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("request-1"),
        kind: "command",
        createdAt: DateTime.makeUnsafe(NOW),
      },
    });
    assert.deepStrictEqual([sentTo(phone), sentTo(laptop), sentTo(tablet)], [1, 1, 1]);

    // The laptop's service is back on the first retry; the tablet's asked for two minutes.
    yield* passTime("5 seconds");
    assert.deepStrictEqual([sentTo(phone), sentTo(laptop), sentTo(tablet)], [1, 2, 1]);
    yield* passTime("115 seconds");
    assert.deepStrictEqual([sentTo(phone), sentTo(laptop), sentTo(tablet)], [1, 2, 2]);

    // A service that keeps failing gets no more tries once the alert is an hour old.
    yield* passTime("1 hour");
    yield* passTime("1 hour");
    const triesToTablet = sentTo(tablet);
    yield* passTime("1 hour");
    assert.deepStrictEqual([sentTo(phone), sentTo(laptop), sentTo(tablet)], [1, 2, triesToTablet]);
    const { subscriptions } = yield* webPush.list;
    assert.match(
      subscriptions.find((subscription) => subscription.endpoint === tablet.endpoint)?.lastError ??
        "",
      new RegExp(`^Gave up after ${triesToTablet} tries\\. HTTP 429`),
    );
  }).pipe(Effect.scoped),
);
