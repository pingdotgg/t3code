import {
  encryptedWebhookAddress,
  encryptWebhook,
  webhookPublicKey,
  WEBHOOK_KEY_NAME,
} from "./encryptedWebhook.ts";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as TestClock from "effect/testing/TestClock";

import { RELAY_HOOK_DELIVERY_TYP, signRelayJwt } from "@t3tools/shared/relayJwt";
import {
  EnvironmentHttpApi,
  type EnvironmentId,
  ScheduledTaskWebhookDeliveryId,
  ScheduledTaskError,
} from "@t3tools/contracts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { CLOUD_MINT_PUBLIC_KEY, RELAY_ISSUER_SECRET } from "../cloud/config.ts";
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
]);

const relayProof = Effect.fn("relayProof")(function* (claims: {
  readonly environmentId: EnvironmentId;
  readonly deliveryId: string;
  readonly receivedAt: string;
  readonly hookId: string;
  readonly privateKey?: string;
}) {
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
  return yield* signRelayJwt({
    privateKey: claims.privateKey ?? mintKeys.privateKey,
    typ: RELAY_HOOK_DELIVERY_TYP,
    payload: {
      iss: relayIssuer,
      aud: `t3-env:${claims.environmentId}`,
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
  extraSecrets?: ReadonlyMap<string, string>,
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
      prefix: "t3-webhook-route-",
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
    for (const [name, value] of linkedSecrets) {
      yield* secretStore.set(name, new TextEncoder().encode(value)).pipe(Effect.orDie);
    }
    for (const [name, value] of extraSecrets ?? []) {
      yield* secretStore.set(name, new TextEncoder().encode(value)).pipe(Effect.orDie);
    }

    const routes = HttpApiBuilder.layer(WebhookTestApi).pipe(
      Layer.provide(WebhookRoute.layer),
      Layer.provide(RelayDeliveryProof.layer),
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
  it.live(
    "delivers held encrypted bytes with the sender's original identity and no relay credentials",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const seed = "x".repeat(32);
          const pin = yield* Effect.promise(() => webhookPublicKey(new TextEncoder().encode(seed)));
          const address = encryptedWebhookAddress(
            "https://connect.invalid/v1/hooks/endpoint",
            "private-task",
            "private-token",
            pin,
          );
          const createdAt = yield* Clock.currentTimeMillis;
          const id = "a83cf87f-2df0-42b7-8f22-34bc9efbe099";
          const seal = (created: number, destination = address) =>
            Effect.promise(() =>
              encryptWebhook(destination, {
                id,
                createdAt: created,
                method: "PATCH",
                query: "private=query",
                headers: { "x-private": "secret", Cookie: "discarded" },
                body: new TextEncoder().encode("private content"),
              }),
            );
          const requests: WebhookTriggerRequest[] = [];
          const { handler } = yield* makeWebhookRouteHarness(
            (input) => {
              requests.push(input);
              return Effect.succeed({ _tag: "not_found" });
            },
            new Map([[WEBHOOK_KEY_NAME, seed]]),
          );
          const held = yield* seal(createdAt);
          const alias = new URL(held.url).pathname.split("/").at(-2)!;
          expect(alias).toMatch(/^[a-zA-Z0-9_-]{43}$/);
          const other = new URL(
            encryptedWebhookAddress(
              "https://connect.invalid/v1/hooks/endpoint",
              "other",
              "rotated",
              pin,
            ),
          ).pathname
            .split("/")
            .at(-2)!;
          expect(other).not.toBe(alias);
          expect(new URL(held.url).hash).toBe("");
          expect(held.body).not.toContain("private");
          const deliver = (body: string, attempt: string, target = alias) =>
            Effect.promise(() =>
              handler(
                post(`/api/hooks/${target}/encrypted-v1`, body, {
                  "x-t3-relay-delivery-id": attempt,
                }),
              ),
            );
          expect((yield* deliver(held.body, "first")).status).toBe(404);
          expect((yield* deliver(held.body, "misrouted", other)).status).toBe(400);
          yield* deliver(held.body, "second");
          expect(requests.map((request) => request.relayDeliveryId)).toEqual(
            Array(2).fill(`encrypted:private-task:${id}`),
          );
          expect(requests[0]).toMatchObject({
            hookId: "private-task",
            token: "private-token",
            method: "PATCH",
            query: "private=query",
            headers: { "x-private": "secret" },
            bodyText: "private content",
          });
          expect(requests[0]?.headers).not.toHaveProperty("cookie");
          const expired = yield* seal(createdAt - 25 * 3_600_000);
          expect((yield* deliver(expired.body, "retry")).status).toBe(400);
          expect((yield* deliver("invalid-ciphertext", "retry")).status).toBe(400);
          expect(requests).toHaveLength(2);
        }),
      ),
  );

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
          "x-t3-relay-delivery-id": "relay-1",
          "x-t3-relay-received-at": receivedAt,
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
        yield* send("/api/hooks/id/tok", { ...relayHeaders, "x-t3-relay-delivery": proof });
        yield* send("/api/hooks/id/tok", relayHeaders);
        yield* send("/api/hooks/id/tok", { ...relayHeaders, "x-t3-relay-delivery": forgedProof });
        yield* send("/api/hooks/id/tok", {
          ...relayHeaders,
          "x-t3-relay-delivery-id": "relay-2",
          "x-t3-relay-delivery": proof,
        });
        yield* send("/api/hooks/other/tok", { ...relayHeaders, "x-t3-relay-delivery": proof });
        expect(received.map((request) => request.relayDeliveryId)).toEqual([
          "relay-1",
          undefined,
          undefined,
          undefined,
          undefined,
        ]);
        expect(received[0]?.receivedAt).toBe(receivedAt);
        expect(received.slice(1).every((request) => request.receivedAt === undefined)).toBe(true);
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
              headers: { Cookie: "t3_session=session-secret", "x-github-event": "push" },
            }),
          ),
        );
        expect(response.status).toBe(202);
        expect(received[0]?.headers).not.toHaveProperty("cookie");
        expect(received[0]?.headers["x-github-event"]).toBe("push");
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
});
