// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no createHmac.
import * as NodeCrypto from "node:crypto";

import { assert, it } from "@effect/vitest";
import {
  DEFAULT_WEBHOOK_SIGNATURE,
  type ManagedPolicyDocument,
  ScheduledTaskUpsertInput,
  SecretRequestError,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import type * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import {
  makeScheduledTaskServiceLayer,
  makeStubLaunchResult,
} from "../../testkit/ScheduledTaskHarness.ts";
import * as ScheduledTaskService from "./ScheduledTaskService.ts";

const decodeUpsertInput = Schema.decodeUnknownEffect(ScheduledTaskUpsertInput);

const waitForSpan = <A, E, R>(work: Effect.Effect<A, E, R>, name: string) =>
  Effect.gen(function* () {
    const done = yield* Deferred.make<void>();
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          if (span.name === name) Deferred.doneUnsafe(done, Effect.void);
        };
        return span;
      },
    });
    const result = yield* work.pipe(Effect.withTracer(tracer));
    yield* Deferred.await(done);
    return result;
  });

type LaunchInput = ThreadLaunchService.ThreadLaunchInput;

const HOOK_SECRET = "hook-secret";
const signed = { ...DEFAULT_WEBHOOK_SIGNATURE, secret: HOOK_SECRET };
const hmac = (secret: string, body: Uint8Array) =>
  NodeCrypto.createHmac("sha256", secret).update(body).digest("hex");

const webhookTaskInput = ({ schedule, ...overrides }: Record<string, unknown> = {}) =>
  decodeUpsertInput({
    id: "scheduled-task:hook",
    title: "Review PRs",
    prompt: "Review this PR: {{body.pull_request.url}}",
    enabled: true,
    schedule: { signature: signed, ...((schedule as object | undefined) ?? { type: "webhook" }) },
    projectId: "project-webhook",
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    ...overrides,
  });

const pullRequestBody = new TextEncoder().encode(
  JSON.stringify({ pull_request: { url: "https://github.com/org/repo/pull/45" } }),
);

/** Signed as the default task expects, unless `headers` brings a signature of its own. */
const requestFor = (
  task: { readonly id: string; readonly webhook?: { readonly path: string } | undefined },
  overrides: Partial<Omit<ScheduledTaskService.WebhookTriggerRequest, "bodyText">> = {},
): ScheduledTaskService.WebhookTriggerRequest => {
  const body = overrides.body ?? pullRequestBody;
  return {
    hookId: task.id,
    token: task.webhook?.path.split("/").at(-1) ?? "",
    method: "POST",
    path: `/api/hooks/${task.id}`,
    query: "",
    body,
    bodyText: new TextDecoder().decode(body),
    ...overrides,
    headers: {
      [DEFAULT_WEBHOOK_SIGNATURE.header]: `sha256=${hmac(HOOK_SECRET, body)}`,
      ...(overrides.headers ?? { "content-type": "application/json" }),
    },
  };
};

/** The pull request again, as a request of its own. */
const nthBody = (n: number) =>
  new TextEncoder().encode(
    JSON.stringify({ n, pull_request: { url: "https://github.com/org/repo/pull/45" } }),
  );

const withService = <A, E>(
  body: (input: {
    readonly service: ScheduledTaskService.ScheduledTaskService["Service"];
    readonly launches: Queue.Queue<LaunchInput>;
    readonly sql: SqlClient.SqlClient;
    readonly secretsByRef: Map<string, string>;
  }) => Effect.Effect<A, E, never>,
  options: {
    readonly failLaunches?: { remaining: number };
    readonly gate?: Deferred.Deferred<void>;
    readonly sql?: SqlClient.SqlClient;
    readonly workers?: Map<string, Effect.Effect<void>>;
    readonly policy?: ManagedPolicyDocument;
  } = {},
) =>
  Effect.gen(function* () {
    const launches = yield* Queue.unbounded<LaunchInput>();
    const secretsByRef = new Map<string, string>();

    const serviceLayer = makeScheduledTaskServiceLayer({
      ...(options.sql === undefined ? {} : { sql: options.sql }),
      ...(options.policy === undefined ? {} : { policy: options.policy }),
      ...(options.workers === undefined
        ? {}
        : {
            scheduler: {
              register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                Effect.gen(function* () {
                  const context = yield* Effect.context<R>();
                  options.workers!.set(
                    name,
                    work.pipe(Effect.provideContext(context), Effect.orDie),
                  );
                }),
            },
          }),
      decorateLaunch: (real) => ({
        ...real,
        isNonGitProject: () => Effect.succeed(false),
        launch: (input) =>
          Effect.suspend(() => {
            const threadId = ThreadId.make("thread-1");
            return Queue.offer(launches, input).pipe(
              Effect.andThen(options.gate ? Deferred.await(options.gate) : Effect.void),
              Effect.andThen(
                Effect.sync(() => {
                  if (options.failLaunches && options.failLaunches.remaining-- > 0)
                    throw new Error("injected start failure");
                }),
              ),
              Effect.as(makeStubLaunchResult(threadId, input, false)),
            );
          }),
      }),
      decorateSecretRequests: (real) => ({
        ...real,
        consume: ({ ref }) => {
          const value = secretsByRef.get(ref);
          secretsByRef.delete(ref);
          return value === undefined
            ? Effect.fail(new SecretRequestError({ reason: "ref_unavailable" }))
            : Effect.succeed(value);
        },
      }),
    });

    return yield* Effect.gen(function* () {
      const service = yield* ScheduledTaskService.ScheduledTaskService;
      const sql = yield* SqlClient.SqlClient;
      return yield* body({ service, launches, sql, secretsByRef });
    }).pipe(Effect.provide(Layer.fresh(serviceLayer)));
  });

it.effect("dispatches exactly the rendered prompt and logs the delivery", () =>
  withService(({ service, launches }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput());
      assert.equal(task.nextRunAt, null);
      assert.isDefined(task.webhook);
      assert.isTrue(task.webhook!.path.startsWith("/api/hooks/scheduled-task%3Ahook/"));
      assert.equal(task.webhook!.url, null);

      const result = yield* service.triggerWebhook(requestFor(task));
      assert.equal(result._tag, "accepted");
      const launched = yield* Queue.take(launches);
      const framed =
        /^Review this PR: <(webhook-data-[0-9a-f]{12})>https:\/\/github\.com\/org\/repo\/pull\/45<\/\1>\n\nText between <\1> and <\/\1> was copied from the webhook request\./;
      const frame = framed.exec(launched.initialMessage?.text ?? "")?.[1];
      assert.isDefined(frame);
      assert.equal(
        launched.commandId,
        `scheduled-task:${task.id}:webhook:${result._tag === "accepted" ? result.deliveryId : ""}`,
      );

      const { deliveries } = yield* service.listWebhookDeliveries({
        id: task.id,
        acceptAnyOutcome: true,
      });
      assert.equal(deliveries.length, 1);
      assert.equal(deliveries[0]?.outcome, "accepted");
      const { delivery } = yield* service.getWebhookDelivery({
        id: task.id,
        deliveryId: deliveries[0]!.id,
      });
      assert.equal(delivery.body, new TextDecoder().decode(pullRequestBody));
      assert.equal(delivery.renderedPrompt, launched.initialMessage?.text);
      const {
        query: _query,
        headers: _headers,
        body: _body,
        bodyTruncated: _bodyTruncated,
        renderedPrompt: _renderedPrompt,
        ...summary
      } = delivery;
      assert.deepEqual(deliveries[0], summary);

      yield* service.triggerWebhook(requestFor(task, { body: nthBody(2) }));
      const next = framed.exec((yield* Queue.take(launches)).initialMessage?.text ?? "")?.[1];
      assert.isDefined(next);
      assert.notEqual(next, frame);
    }),
  ),
);

it("builds the relay hook URL from the managed tunnel's key, never the environment id", () => {
  const relayUrl = "https://relay.example.com/";
  assert.equal(
    ScheduledTaskService.relayHookBaseUrl({
      relayUrl,
      tunnelName: "t3coderelay-managedendpoint-dev-julius-0123456789abcdef",
    }),
    "https://relay.example.com/v1/hooks/0123456789abcdef",
  );
  for (const tunnelName of [undefined, "t3coderelay-managedendpoint", "x-0123456789ABCDEF"]) {
    assert.isNull(ScheduledTaskService.relayHookBaseUrl({ relayUrl, tunnelName }));
  }
});

it.effect("answers not found for a wrong token or unknown hook without logging", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput());
      const wrongToken = yield* service.triggerWebhook(requestFor(task, { token: "nope" }));
      assert.equal(wrongToken._tag, "not_found");
      const unknown = yield* service.triggerWebhook(requestFor(task, { hookId: "missing" }));
      assert.equal(unknown._tag, "not_found");
      assert.equal(
        (yield* service.listWebhookDeliveries({ id: task.id, acceptAnyOutcome: true })).deliveries
          .length,
        0,
      );
    }),
  ),
);

it.effect("rotating the token retires the old URL and saving keeps it", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      const input = yield* webhookTaskInput();
      const { task } = yield* service.upsert(input);
      const saved = yield* service.upsert(yield* webhookTaskInput({ title: "Renamed" }));
      assert.equal(saved.task.webhook?.path, task.webhook?.path);

      const rotated = yield* service.rotateWebhookToken({ id: task.id });
      assert.notEqual(rotated.task.webhook?.path, task.webhook?.path);
      assert.equal((yield* service.triggerWebhook(requestFor(task)))._tag, "not_found");
      assert.equal((yield* service.triggerWebhook(requestFor(rotated.task)))._tag, "accepted");
    }),
  ),
);

it.effect("checks the configured signature and keeps the secret write-only", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(
        yield* webhookTaskInput({
          schedule: {
            type: "webhook",
            signature: {
              header: "X-Hub-Signature-256",
              encoding: "hex",
              prefix: "sha256=",
              secret: "s3cret",
            },
          },
        }),
      );
      assert.deepEqual(task.schedule, {
        type: "webhook",
        signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
        maxDeliveryAgeMinutes: null,
      });
      assert.isTrue(task.webhook?.hasSecret);

      const unsigned = yield* service.triggerWebhook(requestFor(task));
      assert.equal(unsigned._tag, "rejected_signature");

      const signature = `sha256=${NodeCrypto.createHmac("sha256", "s3cret").update(pullRequestBody).digest("hex")}`;
      const signed = yield* service.triggerWebhook(
        requestFor(task, {
          headers: { "content-type": "application/json", "x-hub-signature-256": signature },
        }),
      );
      assert.equal(signed._tag, "accepted");

      const resaved = yield* service.upsert(
        yield* webhookTaskInput({
          schedule: {
            type: "webhook",
            signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
          },
        }),
      );
      assert.isTrue(resaved.task.webhook?.hasSecret);

      const outcomes = (yield* service.listWebhookDeliveries({
        id: task.id,
        acceptAnyOutcome: true,
      })).deliveries.map((delivery) => [delivery.outcome, delivery.signatureVerified]);
      assert.deepEqual(outcomes.toSorted(), [
        ["accepted", true],
        ["rejected_signature", false],
      ]);
    }),
  ),
);

it.effect("a policy without webhook tasks keeps existing ones but refuses saves and requests", () =>
  withService(({ service, sql }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput());
      const timer = yield* webhookTaskInput({
        id: "scheduled-task:timer",
        schedule: { type: "interval", everyMs: 3_600_000 },
      });
      yield* withService(
        ({ service, launches }) =>
          Effect.gen(function* () {
            const blocked = "Example Corp's policy does not allow webhook tasks.";
            const listed = (yield* service.list()).tasks.find(({ id }) => id === task.id);
            assert.equal(listed?.blockedByPolicy, blocked);
            assert.isTrue(listed?.enabled);

            const refused = yield* service.upsert(yield* webhookTaskInput()).pipe(Effect.flip);
            assert.equal(refused.message, blocked);
            const created = yield* service
              .upsert(yield* webhookTaskInput({ id: "scheduled-task:new-hook" }))
              .pipe(Effect.flip);
            assert.equal(created.message, blocked);

            // Turned off, it can still be edited, but not turned back on.
            yield* service.setEnabled({ id: task.id, enabled: false });
            yield* service.upsert(yield* webhookTaskInput({ enabled: false }));
            const reenabled = yield* service
              .setEnabled({ id: task.id, enabled: true })
              .pipe(Effect.flip);
            assert.equal(reenabled.message, blocked);

            const result = yield* service.triggerWebhook(requestFor(task));
            assert.equal(result._tag, "blocked_by_policy");
            assert.equal(yield* Queue.size(launches), 0);
            assert.equal((yield* sql`SELECT * FROM scheduled_task_webhook_deliveries`).length, 0);

            // Timer tasks are unaffected, including a webhook task switched to a timer.
            assert.isUndefined((yield* service.upsert(timer)).task.blockedByPolicy);
            const switched = yield* service.upsert(
              yield* webhookTaskInput({ schedule: { type: "interval", everyMs: 3_600_000 } }),
            );
            assert.isUndefined(switched.task.blockedByPolicy);
          }),
        {
          sql,
          policy: {
            schemaVersion: 1,
            organization: "Example Corp",
            limits: { webhookTasks: false },
          },
        },
      );
    }),
  ),
);

it.effect("logs but does not run deliveries to a disabled task, and refuses run now", () =>
  withService(({ service, launches }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput({ enabled: false }));
      assert.equal((yield* service.triggerWebhook(requestFor(task)))._tag, "disabled");
      assert.equal(yield* Queue.size(launches), 0);
      const runNow = yield* service.runNow({ id: task.id }).pipe(Effect.flip);
      assert.equal(runNow.message, "Webhook tasks run when their URL receives a request.");
    }),
  ),
);

it.effect("keeps credential headers and query values out of the delivery log", () =>
  withService(({ service }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput({ enabled: false }));
      yield* service.triggerWebhook(
        requestFor(task, {
          query: "page=2&api_key=k",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer sender-token",
            "x-webhook-key": "k",
            "x-github-event": "push",
          },
        }),
      );
      const [summary] = (yield* service.listWebhookDeliveries({
        id: task.id,
        acceptAnyOutcome: true,
      })).deliveries;
      const { delivery } = yield* service.getWebhookDelivery({
        id: task.id,
        deliveryId: summary!.id,
      });
      assert.equal(delivery.query, "page=2&api_key=[redacted]");
      assert.equal(delivery.headers.authorization, "[redacted]");
      assert.equal(delivery.headers["x-webhook-key"], "[redacted]");
      assert.equal(delivery.headers["x-github-event"], "push");
    }),
  ),
);

it.effect("a delivery queued behind a run does not start once the task is paused", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    const deliveryReleased = yield* Deferred.make<void>();
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          if (span.name === "ScheduledTaskService.releaseFailedDelivery") {
            Deferred.doneUnsafe(deliveryReleased, Effect.void);
          }
        };
        return span;
      },
    });
    yield* withService(
      ({ service, launches }) =>
        Effect.gen(function* () {
          const { task } = yield* service.upsert(yield* webhookTaskInput());
          yield* service.triggerWebhook(requestFor(task));
          const queued = yield* service.triggerWebhook(requestFor(task, { body: nthBody(2) }));
          yield* Queue.take(launches);
          yield* service.setEnabled({ id: task.id, enabled: false });
          yield* Deferred.succeed(gate, undefined);
          const deliveryId = queued._tag === "accepted" ? queued.deliveryId : undefined;
          yield* Deferred.await(deliveryReleased);
          const delivery = (yield* service.getWebhookDelivery({
            id: task.id,
            deliveryId: deliveryId!,
          })).delivery;
          assert.equal(delivery.outcome, "dispatch_failed");
          assert.equal(delivery.error, "The task was paused before this delivery ran.");
          assert.equal(yield* Queue.size(launches), 0);
        }),
      { gate },
    ).pipe(Effect.withTracer(tracer));
  }),
);

it.effect("a held request already delivered directly runs only once", () =>
  withService(({ service, launches }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput());
      const direct = yield* service.triggerWebhook(
        requestFor(task, { relayDeliveryId: "relay-1" }),
      );
      const replayed = yield* service.triggerWebhook(
        requestFor(task, { relayDeliveryId: "relay-1", receivedAt: "2026-10-04T10:00:00.000Z" }),
      );
      assert.equal(direct._tag, "accepted");
      assert.deepEqual(replayed, { ...direct, outcome: "duplicate" } as typeof replayed);
      yield* Queue.take(launches);
      const logged = (yield* service.listWebhookDeliveries({ id: task.id, acceptAnyOutcome: true }))
        .deliveries;
      assert.equal(logged.length, 1);
    }),
  ),
);

const githubSignature = (secret: string) => `sha256=${hmac(secret, pullRequestBody)}`;

it.effect("a signed body runs once, whatever its headers say and however late it comes back", () =>
  withService(
    ({ service, launches, sql }) =>
      Effect.gen(function* () {
        const { task } = yield* service.upsert(yield* webhookTaskInput());
        yield* service.triggerWebhook(requestFor(task));
        yield* Queue.take(launches);
        yield* TestClock.adjust("90 days");
        const again = requestFor(task, { headers: { "x-github-delivery": "new" }, query: "a=1" });
        assert.deepInclude(yield* service.triggerWebhook(again), { outcome: "duplicate" });
        yield* withService(
          ({ service: restarted }) =>
            Effect.gen(function* () {
              assert.deepInclude(yield* restarted.triggerWebhook(again), { outcome: "duplicate" });
            }),
          { sql, workers: new Map() },
        );
        assert.equal(yield* Queue.size(launches), 0);
      }),
    { workers: new Map() },
  ),
);

it.effect("a signed request that did not run may be retried for a day, then is too old", () =>
  withService(
    ({ service, launches }) =>
      Effect.gen(function* () {
        const { task } = yield* service.upsert(yield* webhookTaskInput({ enabled: false }));
        const [early, late] = [nthBody(1), nthBody(2)].map((body) => requestFor(task, { body }));
        assert.equal((yield* service.triggerWebhook(early!))._tag, "disabled");
        assert.equal((yield* service.triggerWebhook(late!))._tag, "disabled");
        yield* service.setEnabled({ id: task.id, enabled: true });
        yield* TestClock.adjust("24 hours");
        assert.equal((yield* service.triggerWebhook(early!))._tag, "accepted");
        yield* Queue.take(launches);
        yield* TestClock.adjust("1 second");
        assert.equal((yield* service.triggerWebhook(late!))._tag, "expired");
        assert.equal(yield* Queue.size(launches), 0);
      }),
    { workers: new Map() },
  ),
);

it.effect(
  "a task without a signature cannot be turned on, and one saved so before runs nothing",
  () =>
    withService(({ service, launches, sql }) =>
      Effect.gen(function* () {
        const save = Effect.fnUntraced(function* (signature: unknown, enabled: boolean) {
          return yield* service.upsert(
            yield* webhookTaskInput({ enabled, schedule: { type: "webhook", signature } }),
          );
        });
        const problem = /needs a signature check/;
        assert.match((yield* save(undefined, true).pipe(Effect.flip)).message, problem);
        const { task } = yield* save(undefined, false);
        const refused = yield* service.setEnabled({ id: task.id, enabled: true }).pipe(Effect.flip);
        assert.match(refused.message, problem);
        yield* sql`UPDATE scheduled_tasks SET enabled = 1 WHERE task_id = ${task.id}`;
        assert.equal((yield* service.triggerWebhook(requestFor(task)))._tag, "rejected_signature");
        assert.equal(yield* Queue.size(launches), 0);

        yield* save(signed, true);
        // A client that says nothing of the signature leaves it as it is.
        const kept = yield* save(undefined, true);
        assert.isTrue(kept.task.webhook?.hasSecret);
        assert.equal((yield* service.triggerWebhook(requestFor(task)))._tag, "accepted");
      }),
    ),
);

it.effect("a signature can take the user's secret by ref, which works only once", () =>
  withService(({ service, launches, secretsByRef }) =>
    Effect.gen(function* () {
      secretsByRef.set("secret-ref:00000000000000000000000000000001", "github-secret");
      const githubSchedule = (secretRef: string) => ({
        type: "webhook",
        signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=", secretRef },
      });
      const { task } = yield* service.upsert(
        yield* webhookTaskInput({
          schedule: githubSchedule("secret-ref:00000000000000000000000000000001"),
        }),
      );
      assert.isTrue(task.webhook!.hasSecret);
      const signed = yield* service.triggerWebhook(
        requestFor(task, {
          headers: {
            "content-type": "application/json",
            "x-hub-signature-256": githubSignature("github-secret"),
          },
        }),
      );
      assert.equal(signed._tag, "accepted");
      yield* Queue.take(launches);

      const reused = yield* service
        .upsert(
          yield* webhookTaskInput({
            id: "scheduled-task:other",
            schedule: githubSchedule("secret-ref:00000000000000000000000000000001"),
          }),
        )
        .pipe(Effect.flip);
      assert.include(reused.message, "already used");
    }),
  ),
);

it.effect("dedupes replay keys per task, persists them, and expires them after seven days", () =>
  withService(
    ({ service, launches, sql }) =>
      Effect.gen(function* () {
        const schedule = { type: "webhook", dedupe: { replayKey: "{{headers.delivery-id}}" } };
        const { task } = yield* service.upsert(yield* webhookTaskInput({ schedule }));
        const headers = { "delivery-id": "A" };
        const request = requestFor(task, { headers, body: nthBody(2) });
        const first = yield* service.triggerWebhook(requestFor(task, { headers }));
        assert.equal(first._tag === "accepted" && first.outcome, "accepted");
        yield* Queue.take(launches);
        const replay = yield* service.triggerWebhook(request);
        assert.equal(replay._tag === "accepted" && replay.outcome, "duplicate");
        const relabeled = requestFor(task, { headers: { "delivery-id": "B" }, body: nthBody(2) });
        assert.deepInclude(yield* service.triggerWebhook(relabeled), { outcome: "duplicate" });
        assert.equal(yield* Queue.size(launches), 0);
        const other = yield* service.upsert(
          yield* webhookTaskInput({ id: "scheduled-task:other", schedule }),
        );
        yield* service.triggerWebhook(requestFor(other.task, { headers }));
        yield* Queue.take(launches);
        yield* withService(
          ({ service: restarted }) =>
            Effect.gen(function* () {
              const replay = yield* restarted.triggerWebhook(request);
              assert.equal(replay._tag === "accepted" && replay.outcome, "duplicate");
            }),
          { sql, workers: new Map() },
        );
        yield* TestClock.adjust("7 days");
        const expired = yield* service.triggerWebhook(
          requestFor(task, { headers, body: nthBody(3) }),
        );
        assert.equal(expired._tag === "accepted" && expired.outcome, "accepted");
        yield* Queue.take(launches);
        assert.include(
          (yield* service.listWebhookDeliveries({
            id: task.id,
            acceptAnyOutcome: true,
          })).deliveries.map((d) => d.outcome),
          "duplicate",
        );
      }),
    { workers: new Map() },
  ),
);

it.effect("coalesces 3 deliveries into one run with the latest body, headers and query", () => {
  const count = 3;
  const workers = new Map<string, Effect.Effect<void>>();
  return withService(
    ({ service, launches }) =>
      Effect.gen(function* () {
        const { task } = yield* service.upsert(
          yield* webhookTaskInput({
            prompt: "{{body.value}} {{headers.version}} {{query.version}}",
            schedule: {
              type: "webhook",
              dedupe: { coalesceKey: "{{body.key}}", coalesceWindowSeconds: 10 },
            },
          }),
        );
        for (let value = 1; value <= count; value++) {
          const bodyText = JSON.stringify({ key: "B", value });
          yield* service.triggerWebhook(
            requestFor(task, {
              body: new TextEncoder().encode(bodyText),
              headers: { version: String(value) },
              query: `version=${value}`,
            }),
          );
          if (value < count) yield* TestClock.adjust("2 seconds");
        }
        const owner = (yield* service.listWebhookDeliveries({
          id: task.id,
          acceptAnyOutcome: true,
        })).deliveries.find((delivery) => delivery.outcome === "accepted")!;
        assert.isTrue(owner.pendingWindow);
        const beforeDispatch = (yield* service.getWebhookDelivery({
          id: task.id,
          deliveryId: owner.id,
          acceptAnyOutcome: true,
        })).delivery;
        assert.isTrue(beforeDispatch.pendingWindow);
        assert.equal(beforeDispatch.body, JSON.stringify({ key: "B", value: count }));
        assert.equal(beforeDispatch.headers.version, String(count));
        assert.equal(beforeDispatch.query, `version=${count}`);
        assert.equal(
          beforeDispatch.bodyBytes,
          new TextEncoder().encode(beforeDispatch.body).byteLength,
        );
        assert.equal(yield* Queue.size(launches), 0);
        yield* workers.get("webhook-coalescing")!;
        assert.equal(yield* Queue.size(launches), 0);
        yield* TestClock.adjust("6 seconds");
        yield* workers.get("webhook-coalescing")!;
        const launched = yield* Queue.take(launches);
        assert.equal(
          (launched.initialMessage!.text.match(new RegExp(`>${count}<`, "g")) ?? []).length,
          3,
        );
        yield* workers.get("webhook-coalescing")!;
        assert.equal(yield* Queue.size(launches), 0);
        const outcomes = (yield* service.listWebhookDeliveries({
          id: task.id,
          acceptAnyOutcome: true,
        })).deliveries.map((d) => d.outcome);
        const afterDispatch = (yield* service.getWebhookDelivery({
          id: task.id,
          deliveryId: owner.id,
          acceptAnyOutcome: true,
        })).delivery;
        assert.isFalse(afterDispatch.pendingWindow);
        assert.equal(afterDispatch.body, beforeDispatch.body);
        assert.include(afterDispatch.renderedPrompt!, `>${count}<`);
        assert.equal(outcomes.filter((o) => o === "accepted").length, 1);
        assert.equal(outcomes.filter((o) => o === "coalesced").length, count - 1);
      }),
    { workers },
  );
});

it.effect("recovers a persisted coalescing window after restarting the service", () => {
  const workers = new Map<string, Effect.Effect<void>>();
  return withService(
    ({ service, sql }) =>
      Effect.gen(function* () {
        const { task } = yield* service.upsert(
          yield* webhookTaskInput({
            schedule: {
              type: "webhook",
              dedupe: { coalesceKey: "{{headers.content-type}}", coalesceWindowSeconds: 10 },
            },
          }),
        );
        yield* service.triggerWebhook(requestFor(task));
        yield* TestClock.adjust("4 seconds");
        const restartedWorkers = new Map<string, Effect.Effect<void>>();
        yield* withService(
          ({ launches }) =>
            Effect.gen(function* () {
              yield* restartedWorkers.get("webhook-coalescing")!;
              assert.equal(yield* Queue.size(launches), 0);
              yield* TestClock.adjust("6 seconds");
              yield* restartedWorkers.get("webhook-coalescing")!;
              yield* Queue.take(launches);
              yield* restartedWorkers.get("webhook-coalescing")!;
              assert.equal(yield* Queue.size(launches), 0);
              assert.equal((yield* sql`SELECT * FROM scheduled_task_webhook_pending`).length, 0);
            }),
          { sql, workers: restartedWorkers },
        );
      }),
    { workers },
  );
});

it.effect(
  "a delivery an older version queued without a signature does not run after the update",
  () => {
    const workers = new Map<string, Effect.Effect<void>>();
    return withService(
      ({ service, sql }) =>
        Effect.gen(function* () {
          const { task } = yield* service.upsert(
            yield* webhookTaskInput({
              schedule: {
                type: "webhook",
                dedupe: { coalesceKey: "{{headers.content-type}}", coalesceWindowSeconds: 10 },
              },
            }),
          );
          yield* service.triggerWebhook(requestFor(task));
          // The task has a signature by now, but the request it queued was never checked.
          yield* sql`UPDATE scheduled_task_webhook_pending
          SET task_json = json_set(task_json, '$.schedule.signature', NULL)
          WHERE task_id = ${task.id}`;
          yield* TestClock.adjust("10 seconds");
          const restartedWorkers = new Map<string, Effect.Effect<void>>();
          yield* withService(
            ({ launches }) =>
              Effect.gen(function* () {
                yield* waitForSpan(
                  restartedWorkers.get("webhook-coalescing")!,
                  "ScheduledTaskService.dispatchPendingWebhook",
                );
                assert.equal(yield* Queue.size(launches), 0);
                assert.equal((yield* sql`SELECT * FROM scheduled_task_webhook_pending`).length, 0);
                const [delivery] = (yield* service.listWebhookDeliveries({
                  id: task.id,
                  acceptAnyOutcome: true,
                })).deliveries;
                assert.equal(delivery?.outcome, "dispatch_failed");
                assert.equal(delivery?.error, "The request was accepted without a signature.");
              }),
            { sql, workers: restartedWorkers },
          );
        }),
      { workers },
    );
  },
);

it.effect("a signed request that joins an older unsigned one still runs", () => {
  const workers = new Map<string, Effect.Effect<void>>();
  return withService(
    ({ service, sql, launches }) =>
      Effect.gen(function* () {
        const { task } = yield* service.upsert(
          yield* webhookTaskInput({
            schedule: {
              type: "webhook",
              dedupe: { coalesceKey: "{{headers.content-type}}", coalesceWindowSeconds: 10 },
            },
          }),
        );
        yield* service.triggerWebhook(requestFor(task));
        yield* sql`UPDATE scheduled_task_webhook_pending
          SET task_json = json_set(task_json, '$.schedule.signature', NULL)
          WHERE task_id = ${task.id}`;
        const signed = yield* service.triggerWebhook(requestFor(task, { body: nthBody(2) }));
        assert.deepInclude(signed, { outcome: "coalesced" });
        yield* TestClock.adjust("10 seconds");
        yield* waitForSpan(
          workers.get("webhook-coalescing")!,
          "ScheduledTaskService.dispatchPendingWebhook",
        );
        assert.equal(yield* Queue.size(launches), 1);
      }),
    { workers },
  );
});

it.effect("a relayed delivery refused for its signature runs once the secret is right", () =>
  withService(({ service, launches }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput());
      const refused = yield* service.triggerWebhook(
        requestFor(task, {
          relayDeliveryId: "relay-1",
          headers: { [DEFAULT_WEBHOOK_SIGNATURE.header]: "sha256=00" },
        }),
      );
      assert.equal(refused._tag, "rejected_signature");
      const resent = yield* service.triggerWebhook(
        requestFor(task, { relayDeliveryId: "relay-1" }),
      );
      assert.deepInclude(resent, { outcome: "accepted" });
      yield* Queue.take(launches);
    }),
  ),
);

it.effect("queue-full deliveries release replay keys so a later retry runs", () =>
  Effect.gen(function* () {
    const gate = yield* Deferred.make<void>();
    yield* withService(
      ({ service, launches }) =>
        Effect.gen(function* () {
          const { task } = yield* service.upsert(
            yield* webhookTaskInput({
              schedule: { type: "webhook", dedupe: { replayKey: "{{headers.delivery-id}}" } },
            }),
          );
          const request = (i: number) =>
            requestFor(task, { headers: { "delivery-id": String(i) }, body: nthBody(i) });
          for (let i = 0; i < 20; i++) yield* service.triggerWebhook(request(i));
          yield* Queue.take(launches);
          const full = yield* service.triggerWebhook(request(20));
          assert.equal(full._tag === "rate_limited" && full.outcome, "queue_full");
          yield* Deferred.succeed(gate, undefined);
          for (let i = 1; i < 20; i++) yield* Queue.take(launches);
          const retry = yield* service.triggerWebhook(request(20));
          assert.equal(retry._tag === "accepted" && retry.outcome, "accepted");
          yield* Queue.take(launches);
        }),
      { gate },
    );
  }),
);

it.effect("throttles bad-signature logging without starving validly signed deliveries", () =>
  withService(({ service, sql, launches }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(
        yield* webhookTaskInput({
          schedule: {
            type: "webhook",
            signature: { header: "signature", encoding: "hex", prefix: "", secret: "secret" },
          },
        }),
      );
      const results = yield* Effect.forEach(Array.from({ length: 75 }), () =>
        service.triggerWebhook(requestFor(task)),
      );
      assert.equal(results.filter((result) => result._tag === "rejected_signature").length, 75);
      assert.equal((yield* sql`SELECT * FROM scheduled_task_webhook_deliveries`).length, 50);
      assert.equal((yield* sql`SELECT * FROM mncode_webhook_bodies`).length, 0);

      const signature = NodeCrypto.createHmac("sha256", "secret")
        .update(pullRequestBody)
        .digest("hex");
      const valid = yield* service.triggerWebhook(requestFor(task, { headers: { signature } }));
      assert.equal(valid._tag, "accepted");
      yield* Queue.take(launches);
    }),
  ),
);

it.effect("start failures release both replay keys and relay claims for redelivery", () =>
  withService(
    ({ service, sql, launches }) =>
      Effect.gen(function* () {
        const { task } = yield* service.upsert(
          yield* webhookTaskInput({
            schedule: { type: "webhook", dedupe: { replayKey: "{{body}}" } },
          }),
        );
        const request = requestFor(task, { relayDeliveryId: "failed-start" });
        yield* waitForSpan(
          service.triggerWebhook(request),
          "ScheduledTaskService.runWebhookDelivery",
        );
        yield* Queue.take(launches);
        assert.equal((yield* sql`SELECT * FROM scheduled_task_webhook_replay_keys`).length, 0);
        assert.equal((yield* sql`SELECT * FROM scheduled_task_webhook_relay_deliveries`).length, 0);
        assert.equal((yield* service.list()).tasks[0]!.lastRunError, "injected start failure");
        const retry = yield* waitForSpan(
          service.triggerWebhook(request),
          "ScheduledTaskService.runWebhookDelivery",
        );
        assert.equal(retry._tag === "accepted" && retry.outcome, "accepted");
        yield* Queue.take(launches);
        assert.equal((yield* service.list()).tasks[0]!.lastRunStatus, "succeeded");
      }),
    { failLaunches: { remaining: 1 } },
  ),
);

it.effect("main retention keeps fifty runs and preserves filtered and dedupe buckets", () =>
  withService(({ service, sql, launches }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(yield* webhookTaskInput());
      yield* service.triggerWebhook(requestFor(task));
      yield* Queue.take(launches);
      for (const outcome of ["filtered", "duplicate"]) {
        yield* sql`WITH RECURSIVE n(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM n WHERE value < 20)
        INSERT INTO scheduled_task_webhook_deliveries
        SELECT ${outcome} || n.value, d.task_id, d.received_at, d.method, d.query, d.headers_json, d.body,
          d.body_bytes, d.body_truncated, ${outcome}, d.signature_verified, d.missing_fields_json, d.rendered_prompt, d.error
        FROM n CROSS JOIN (SELECT * FROM scheduled_task_webhook_deliveries WHERE outcome = 'accepted' LIMIT 1) d`;
      }
      for (let i = 0; i < 59; i++) {
        const request = requestFor(task, { body: nthBody(i) });
        assert.equal((yield* service.triggerWebhook(request))._tag, "accepted");
        yield* Queue.take(launches);
      }
      const counts = yield* sql<{
        outcome: string;
        count: number;
      }>`SELECT outcome, COUNT(*) AS count FROM scheduled_task_webhook_deliveries GROUP BY outcome ORDER BY outcome`;
      assert.deepEqual(counts, [
        { outcome: "accepted", count: 50 },
        { outcome: "duplicate", count: 20 },
        { outcome: "filtered", count: 20 },
      ]);
    }),
  ),
);

it.effect("checks filters after the signature and max age, and runs only matching deliveries", () =>
  withService(({ service, launches }) =>
    Effect.gen(function* () {
      const { task } = yield* service.upsert(
        yield* webhookTaskInput({
          schedule: {
            type: "webhook",
            signature: {
              header: "x-hub-signature-256",
              encoding: "hex",
              prefix: "sha256=",
              secret: "s3cret",
            },
            maxDeliveryAgeMinutes: 30,
            filters: [
              { path: "headers.x-github-event", op: "equals", value: "pull_request" },
              { path: "body.action", op: "in", value: ["opened", "reopened"] },
            ],
          },
        }),
      );
      const delivery = (
        event: string,
        action: string,
        options: {
          readonly signed?: boolean;
          readonly receivedAt?: string;
          readonly number?: number;
        } = {},
      ) => {
        const url = `https://github.com/org/repo/pull/${options.number ?? 45}`;
        const body = new TextEncoder().encode(JSON.stringify({ action, pull_request: { url } }));
        const signature = `sha256=${NodeCrypto.createHmac("sha256", "s3cret").update(body).digest("hex")}`;
        return requestFor(task, {
          headers: {
            "content-type": "application/json",
            "x-github-event": event,
            ...(options.signed === false ? {} : { "x-hub-signature-256": signature }),
          },
          body,
          ...(options.receivedAt === undefined
            ? {}
            : { relayDeliveryId: "old", receivedAt: options.receivedAt }),
        });
      };
      const now = yield* DateTime.now;
      const old = DateTime.formatIso(DateTime.subtract(now, { minutes: 31 }));

      // A request failing a filter is still refused first for its signature or age.
      const unsigned = yield* service.triggerWebhook(delivery("push", "opened", { signed: false }));
      assert.equal(unsigned._tag, "rejected_signature");
      const tooOld = yield* service.triggerWebhook(delivery("push", "opened", { receivedAt: old }));
      assert.equal(tooOld._tag, "expired");

      const wrongEvent = yield* service.triggerWebhook(delivery("push", "opened"));
      const wrongAction = yield* service.triggerWebhook(delivery("pull_request", "closed"));
      assert.deepInclude(wrongEvent, { _tag: "accepted", outcome: "filtered" });
      assert.deepInclude(wrongAction, { _tag: "accepted", outcome: "filtered" });
      assert.equal(yield* Queue.size(launches), 0);
      const [listed] = (yield* service.list()).tasks;
      assert.equal(listed?.runCount, 0);
      assert.equal(listed?.lastRunStatus, "never");

      const relabeled = yield* service.triggerWebhook(delivery("pull_request", "opened"));
      assert.deepInclude(relabeled, { _tag: "accepted", outcome: "duplicate" });
      assert.equal(yield* Queue.size(launches), 0);

      const matched = yield* service.triggerWebhook(
        delivery("pull_request", "opened", { number: 46 }),
      );
      assert.deepInclude(matched, { _tag: "accepted", outcome: "accepted" });
      assert.include((yield* Queue.take(launches)).initialMessage?.text ?? "", "pull/46");

      const deliveries = (yield* service.listWebhookDeliveries({
        id: task.id,
        acceptAnyOutcome: true,
      })).deliveries;
      const filtered = deliveries
        .filter((entry) => entry.outcome === "filtered")
        .map((entry) => [entry.signatureVerified, entry.error]);
      assert.sameDeepMembers(filtered, [
        [true, "Filter 1 (headers.x-github-event) did not match."],
        [true, "Filter 2 (body.action) did not match."],
      ]);
    }),
  ),
);
