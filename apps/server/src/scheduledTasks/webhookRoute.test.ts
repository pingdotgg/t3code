import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as TestClock from "effect/testing/TestClock";

import { RELAY_HOOK_DELIVERY_TYP, signRelayJwt } from "@t2code/shared/relayJwt";
import type { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t2code/contracts/environmentHttp";
import {
  ScheduledTaskWebhookDeliveryId,
  ScheduledTaskError,
} from "@t2code/contracts/scheduledTask";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { CLOUD_MINT_PUBLIC_KEY, RELAY_ISSUER_SECRET, RELAY_URL_SECRET } from "../cloud/config.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Workflows from "../workflows/Workflows.ts";
import { makeScheduledTaskServiceLayer } from "../../testkit/ScheduledTaskHarness.ts";
import * as RelayDeliveryProof from "./RelayDeliveryProof.ts";
import {
  ScheduledTaskService,
  type WebhookTriggerRequest,
  type WebhookTriggerResult,
} from "./ScheduledTaskService.ts";
import { WEBHOOK_MAX_BODY_BYTES } from "./webhookRoute.ts";
import * as WebhookRoute from "./webhookRoute.ts";

class WebhookTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.webhooks) {}

const relayIssuer = "https://relay.example.test";
const mintKeys = NodeCrypto.generateKeyPairSync("ed25519", {
  privateKeyEncoding: { format: "pem", type: "pkcs8" },
  publicKeyEncoding: { format: "pem", type: "spki" },
});
const linkedSecrets: ReadonlyMap<string, string> = new Map([
  [CLOUD_MINT_PUBLIC_KEY, mintKeys.publicKey],
  [RELAY_ISSUER_SECRET, relayIssuer],
  // Nothing listens here, so mint key discovery fails.
  [RELAY_URL_SECRET, "http://127.0.0.1:9"],
]);

const relayProof = Effect.fn("relayProof")(function* (claims: {
  readonly environmentId: EnvironmentId;
  readonly deliveryId: string;
  readonly receivedAt: string;
  readonly hookId: string;
  readonly privateKey?: string;
  readonly kid?: string;
}) {
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
  return yield* signRelayJwt({
    privateKey: claims.privateKey ?? mintKeys.privateKey,
    typ: RELAY_HOOK_DELIVERY_TYP,
    kid: claims.kid,
    payload: {
      iss: relayIssuer,
      aud: `t2-env:${claims.environmentId}`,
      sub: claims.environmentId,
      jti: `proof:${claims.deliveryId}`,
      iat: now,
      exp: now + 3_600,
      environmentId: claims.environmentId,
      deliveryId: claims.deliveryId,
      receivedAt: claims.receivedAt,
      hookId: claims.hookId,
    },
  }).pipe(Effect.provide(PlatformNodeCrypto.layerSignature));
});

const makeWebhookRouteHarness = (
  trigger: (
    request: WebhookTriggerRequest,
  ) => Effect.Effect<WebhookTriggerResult, ScheduledTaskError>,
  secrets: ReadonlyMap<string, string> = linkedSecrets,
) =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    const workflowDeliveries: Array<Parameters<Workflows.Workflows["Service"]["deliver"]>[0]> = [];
    const layerNode = Layer.mergeAll(
      NodeServices.layer,
      PlatformNodeCrypto.layer,
      PlatformNodeCrypto.layerSignature,
    );
    const layerConfig = ServerConfig.layerTest("/repo", {
      prefix: "t2-webhook-route-",
    }).pipe(Layer.provide(layerNode));
    const layerSecretStore = ServerSecretStore.layer.pipe(
      Layer.provide(layerConfig),
      Layer.provide(layerNode),
    );
    const layerEnvironment = ServerEnvironment.layer.pipe(
      Layer.provide(
        Layer.mergeAll(layerConfig, layerSecretStore, ServerSettings.layerTest(), layerNode),
      ),
    );
    const layerObservedScheduledTasks = Layer.effect(
      ScheduledTaskService,
      Effect.map(Effect.service(ScheduledTaskService), (real) =>
        ScheduledTaskService.of({
          ...real,
          triggerWebhook: trigger,
        }),
      ),
    ).pipe(Layer.provide(makeScheduledTaskServiceLayer()));

    const layerWorkflows = Layer.succeed(
      Workflows.Workflows,
      Workflows.Workflows.of({
        ...Workflows.off,
        deliver: (delivery) =>
          Effect.sync(() => {
            workflowDeliveries.push(delivery);
            return delivery.token === "tok" ? Option.some({ runId: "run-1" }) : Option.none();
          }).pipe(
            Effect.filterOrFail(
              () => delivery.token !== "busy",
              () => new Workflows.WorkflowHookBusyError({ hook: "push" }),
            ),
          ),
      }),
    );

    const seedContext = yield* Layer.build(Layer.mergeAll(layerSecretStore, layerEnvironment)).pipe(
      Effect.orDie,
    );
    const secretStore = Context.get(seedContext, ServerSecretStore.ServerSecretStore);
    const env = Context.get(seedContext, ServerEnvironment.ServerEnvironment);
    const environmentId = yield* env.getEnvironmentId;
    for (const [name, value] of secrets) {
      yield* secretStore.set(name, new TextEncoder().encode(value)).pipe(Effect.orDie);
    }

    const routes = HttpApiBuilder.layer(WebhookTestApi).pipe(
      Layer.provide(WebhookRoute.layer),
      Layer.provide(RelayDeliveryProof.layer.pipe(Layer.provide(FetchHttpClient.layer))),
      Layer.provide(layerObservedScheduledTasks),
      Layer.provide(Layer.mergeAll(layerWorkflows, ManagedPolicy.layerTest())),
      Layer.provide(Layer.succeed(ServerSecretStore.ServerSecretStore, secretStore)),
      Layer.provide(Layer.succeed(ServerEnvironment.ServerEnvironment, env)),
      Layer.provide(
        HttpPlatform.layer.pipe(
          Layer.provideMerge(NodeServices.layer),
          Layer.provideMerge(Etag.layerWeak),
        ),
      ),
      Layer.provide(layerNode),
      Layer.provideMerge(Layer.succeed(Clock.Clock, clock)),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    return { handler, environmentId, workflowDeliveries };
  });

const post = (
  path: string,
  body: string | Uint8Array<ArrayBuffer>,
  headers: Record<string, string> = {},
) => new Request(`http://env.local${path}`, { method: "POST", body, headers });

describe("webhook route", () => {
  it.effect("a workflow's hook starts a run and never reaches the scheduled tasks", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let tasks = 0;
        const { handler, workflowDeliveries } = yield* makeWebhookRouteHarness(() => {
          tasks += 1;
          return Effect.succeed({ _tag: "not_found" });
        });
        const send = (token: string) =>
          Effect.promise(() =>
            handler(
              post(`/api/hooks/wf-inbound.push/${token}?a=1`, "hello", { "X-Delivery": "d1" }),
            ),
          );
        const accepted = yield* send("tok");
        expect(accepted.status).toBe(202);
        expect(yield* Effect.promise(() => accepted.json())).toEqual({ runId: "run-1" });
        expect((yield* send("wrong")).status).toBe(404);
        const busy = yield* send("busy");
        expect([busy.status, busy.headers.get("retry-after")]).toEqual([429, "60"]);
        expect(yield* Effect.promise(() => busy.json())).toEqual({ error: "rate_limited" });
        expect(tasks).toBe(0);
        expect(workflowDeliveries[0]).toMatchObject({
          hookId: "wf-inbound.push",
          request: {
            method: "POST",
            query: "a=1",
            body: "hello",
            headers: { "x-delivery": "d1" },
          },
        });
      }),
    ),
  );

  it.effect("trusts the relay's delivery id and receive time only with its signed proof", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const receivedAt = "2026-10-04T10:00:00.000Z";
        yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(receivedAt)));
        const received: Array<WebhookTriggerRequest> = [];
        const { handler, environmentId } = yield* makeWebhookRouteHarness((request) => {
          received.push(request);
          return Effect.succeed({
            _tag: "accepted",
            deliveryId: ScheduledTaskWebhookDeliveryId.make("delivery:1"),
            outcome: "accepted",
          });
        });
        const send = (path: string, headers: Record<string, string>) =>
          Effect.promise(() => handler(post(path, "{}", headers)));
        const relayHeaders = {
          "x-t2-relay-delivery-id": "relay-1",
          "x-t2-relay-received-at": receivedAt,
        };
        const forged = NodeCrypto.generateKeyPairSync("ed25519", {
          privateKeyEncoding: { format: "pem", type: "pkcs8" },
          publicKeyEncoding: { format: "pem", type: "spki" },
        });
        const proof = yield* relayProof({
          environmentId,
          deliveryId: "relay-1",
          receivedAt,
          hookId: "id",
        });
        const forgedProof = yield* relayProof({
          environmentId,
          deliveryId: "relay-1",
          receivedAt,
          hookId: "id",
          privateKey: forged.privateKey,
        });
        yield* send("/api/hooks/id/tok", { ...relayHeaders, "x-t2-relay-delivery": proof });
        yield* send("/api/hooks/id/tok", relayHeaders);
        yield* send("/api/hooks/id/tok", { ...relayHeaders, "x-t2-relay-delivery": forgedProof });
        yield* send("/api/hooks/id/tok", {
          ...relayHeaders,
          "x-t2-relay-delivery-id": "relay-2",
          "x-t2-relay-delivery": proof,
        });
        yield* send("/api/hooks/other/tok", { ...relayHeaders, "x-t2-relay-delivery": proof });
        expect(received.map((request) => request.relayDeliveryId)).toEqual([
          "relay-1",
          undefined,
          undefined,
          undefined,
          undefined,
        ]);
        expect(received[0]?.receivedAt).toBe(receivedAt);
        expect(received.slice(1).every((request) => request.receivedAt === undefined)).toBe(true);

        // A proof from a key the host cannot look up yet is retried, not demoted to a direct call.
        const rotatedProof = yield* relayProof({
          environmentId,
          deliveryId: "relay-1",
          receivedAt,
          hookId: "id",
          privateKey: forged.privateKey,
          kid: "successor-key",
        });
        const retried = yield* send("/api/hooks/id/tok", {
          ...relayHeaders,
          "x-t2-relay-delivery": rotatedProof,
        });
        expect(retried.status).toBe(503);
        expect(received).toHaveLength(5);
      }),
    ),
  );

  it.effect("trusts no relay headers on an environment not linked to T2 Connect", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const receivedAt = "2026-10-04T10:00:00.000Z";
        yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(receivedAt)));
        const received: Array<WebhookTriggerRequest> = [];
        const { handler, environmentId } = yield* makeWebhookRouteHarness((request) => {
          received.push(request);
          return Effect.succeed({ _tag: "not_found" });
        }, new Map());
        const proof = yield* relayProof({
          environmentId,
          deliveryId: "relay-1",
          receivedAt,
          hookId: "id",
        });
        yield* Effect.promise(() =>
          handler(
            post("/api/hooks/id/tok", "{}", {
              "x-t2-relay-delivery-id": "relay-1",
              "x-t2-relay-received-at": receivedAt,
              "x-t2-relay-delivery": proof,
            }),
          ),
        );
        expect(received[0]?.relayDeliveryId).toBeUndefined();
      }),
    ),
  );

  it.effect("keeps a browser's session cookie out of the request a task reads", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const received: Array<WebhookTriggerRequest> = [];
        const { handler } = yield* makeWebhookRouteHarness((request) => {
          received.push(request);
          return Effect.succeed({
            _tag: "accepted",
            deliveryId: ScheduledTaskWebhookDeliveryId.make("delivery:1"),
            outcome: "accepted",
          });
        });
        const response = yield* Effect.promise(() =>
          handler(
            new Request("http://env.local/api/hooks/id/tok", {
              headers: { Cookie: "t2_session=session-secret", "x-github-event": "push" },
            }),
          ),
        );
        expect(response.status).toBe(202);
        expect(received[0]?.headers).not.toHaveProperty("cookie");
        expect(received[0]?.headers["x-github-event"]).toBe("push");
      }),
    ),
  );

  it.effect("maps service outcomes to status codes and names each outcome for the relay", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const deliveryId = ScheduledTaskWebhookDeliveryId.make("delivery:1");
        const cases: ReadonlyArray<[WebhookTriggerResult, number, string]> = [
          [{ _tag: "accepted", deliveryId, outcome: "accepted" }, 202, "accepted"],
          [{ _tag: "accepted", deliveryId, outcome: "duplicate" }, 202, "duplicate"],
          [{ _tag: "accepted", deliveryId, outcome: "prompt_too_long" }, 202, "prompt_too_long"],
          [{ _tag: "accepted", deliveryId, outcome: "filtered" }, 202, "filtered"],
          [{ _tag: "not_found" }, 404, "not_found"],
          [{ _tag: "rejected_signature" }, 401, "rejected_signature"],
          [{ _tag: "disabled" }, 409, "disabled"],
          [{ _tag: "blocked_by_policy" }, 403, "blocked_by_policy"],
          [{ _tag: "rate_limited", outcome: "rate_limited" }, 429, "rate_limited"],
          [{ _tag: "rate_limited", outcome: "queue_full" }, 429, "queue_full"],
          [{ _tag: "expired" }, 410, "expired"],
        ];
        for (const [result, status, outcome] of cases) {
          const { handler } = yield* makeWebhookRouteHarness(() => Effect.succeed(result));
          const response = yield* Effect.promise(() => handler(post("/api/hooks/id/tok", "{}")));
          expect(response.status).toBe(status);
          expect(response.headers.get("x-t2-hook-outcome")).toBe(outcome);
          if (status === 429) {
            expect(yield* Effect.promise(() => response.json())).toEqual({ error: outcome });
          }
        }
      }),
    ),
  );

  it.effect("rejects oversized bodies and malformed paths before reaching the service", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let calls = 0;
        const { handler } = yield* makeWebhookRouteHarness(() => {
          calls += 1;
          return Effect.succeed({ _tag: "not_found" });
        });
        const big = new Uint8Array(WEBHOOK_MAX_BODY_BYTES + 1);
        expect((yield* Effect.promise(() => handler(post("/api/hooks/id/tok", big)))).status).toBe(
          413,
        );
        expect((yield* Effect.promise(() => handler(post("/api/hooks/id", "{}")))).status).toBe(
          404,
        );
        expect(
          (yield* Effect.promise(() => handler(post("/api/hooks/id/tok/extra", "{}")))).status,
        ).toBe(404);
        expect(
          (yield* Effect.promise(() => handler(post("/api/hooks/%E0/tok", "{}")))).status,
        ).toBe(404);
        const chunked = new ReadableStream<Uint8Array>({
          start(controller) {
            for (let sent = 0; sent <= WEBHOOK_MAX_BODY_BYTES; sent += 64 * 1024) {
              controller.enqueue(new Uint8Array(64 * 1024));
            }
            controller.close();
          },
        });
        const streamed = yield* Effect.promise(() =>
          handler(
            new Request("http://env.local/api/hooks/id/tok", {
              method: "POST",
              body: chunked,
              // Node's fetch needs duplex for streamed bodies.
              duplex: "half",
            }),
          ),
        );
        expect(streamed.status).toBe(413);
        expect(calls).toBe(0);
      }),
    ),
  );

  it.effect("refuses HEAD probes without triggering the hook", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let calls = 0;
        const { handler } = yield* makeWebhookRouteHarness(() => {
          calls += 1;
          return Effect.succeed({
            _tag: "accepted",
            deliveryId: ScheduledTaskWebhookDeliveryId.make("delivery:1"),
            outcome: "accepted",
          });
        });
        const response = yield* Effect.promise(() =>
          handler(new Request("http://env.local/api/hooks/id/tok", { method: "HEAD" })),
        );
        expect(response.status).toBe(405);
        expect(response.headers.get("allow")).toBe("GET, POST, PUT, PATCH");
        expect(response.headers.get("x-t2-hook-outcome")).toBe("method_not_allowed");
        expect(calls).toBe(0);
        const get = yield* Effect.promise(() =>
          handler(new Request("http://env.local/api/hooks/id/tok")),
        );
        expect(get.status).toBe(202);
        expect(calls).toBe(1);
      }),
    ),
  );

  it.effect("hides service failures and defects behind a fixed 500", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const failures = [
          Effect.fail(new ScheduledTaskError({ message: "database locked" })),
          Effect.die(new Error("database exploded")),
        ];
        for (const failure of failures) {
          const { handler } = yield* makeWebhookRouteHarness(() => failure);
          const response = yield* Effect.promise(() => handler(post("/api/hooks/id/tok", "{}")));
          expect(response.status).toBe(500);
          expect(yield* Effect.promise(() => response.json())).toEqual({ error: "internal_error" });
        }
      }),
    ),
  );
});
