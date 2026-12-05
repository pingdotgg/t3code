import { describe, expect, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";

import { ExpoPushSender, layer, RECEIPT_DELAY } from "./ExpoPushSender.ts";
import { MobilePushDevices } from "./MobilePushDevices.ts";

const SECRET = "expo-access-token-that-must-stay-secret";

interface Sent {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

function harness(options: {
  readonly env?: Record<string, string>;
  readonly respond: (sent: Sent) => Effect.Effect<Response, never> | Response;
}) {
  const sent: Sent[] = [];
  const removed: string[][] = [];
  const logs: string[] = [];
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      const entry: Sent = {
        url: request.url,
        headers: request.headers,
        body:
          request.body._tag === "Uint8Array"
            ? JSON.parse(new TextDecoder().decode(request.body.body))
            : null,
      };
      sent.push(entry);
      const response = options.respond(entry);
      return HttpClientResponse.fromWeb(
        request,
        Effect.isEffect(response) ? yield* response : response,
      );
    }),
  );
  const devices = MobilePushDevices.of({
    register: () => Effect.void,
    unregister: () => Effect.void,
    listTokens: Effect.succeed([]),
    removeTokens: (tokens) => Effect.sync(() => void removed.push([...tokens])),
  });
  const logger = Logger.make(({ message }) => void logs.push(JSON.stringify(message)));
  const testLayer = layer.pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
    Layer.provide(Layer.succeed(MobilePushDevices, devices)),
    Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: options.env ?? {} }))),
    Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
  );
  return { sent, removed, logs, testLayer };
}

const message = (to: string) => ({
  to,
  title: "Fix login",
  body: "Agent finished · Web",
  data: { deepLink: "/threads/env/thread", environmentId: "env", threadId: "thread" },
});

const tickets = (data: ReadonlyArray<unknown>) => Response.json({ data });

describe("ExpoPushSender", () => {
  it.effect("sends one batch with every token and no credential when none is configured", () => {
    const { sent, testLayer } = harness({
      respond: () =>
        tickets([
          { status: "ok", id: "a" },
          { status: "ok", id: "b" },
        ]),
    });
    return Effect.gen(function* () {
      const sender = yield* ExpoPushSender;
      yield* sender.send([message("ExponentPushToken[a]"), message("ExponentPushToken[b]")]);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.url).toBe("https://exp.host/--/api/v2/push/send");
      expect(sent[0]?.headers.authorization).toBeUndefined();
      expect(sent[0]?.body).toEqual([
        {
          ...message("ExponentPushToken[a]"),
          sound: "default",
          priority: "high",
          channelId: "agent-alerts",
        },
        {
          ...message("ExponentPushToken[b]"),
          sound: "default",
          priority: "high",
          channelId: "agent-alerts",
        },
      ]);
    }).pipe(Effect.provide(testLayer), Effect.scoped);
  });

  it.effect("splits more than 100 messages into Expo-sized batches", () => {
    const { sent, testLayer } = harness({
      respond: ({ body }) =>
        tickets((body as ReadonlyArray<unknown>).map(() => ({ status: "error", details: {} }))),
    });
    return Effect.gen(function* () {
      const sender = yield* ExpoPushSender;
      yield* sender.send(
        Array.from({ length: 150 }, (_, index) => message(`ExponentPushToken[${index}]`)),
      );
      expect(sent.map(({ body }) => (body as ReadonlyArray<unknown>).length)).toEqual([100, 50]);
    }).pipe(Effect.provide(testLayer), Effect.scoped);
  });

  it.effect("sends the configured access token but never logs it", () => {
    const { sent, logs, testLayer } = harness({
      env: { L3CODE_EXPO_ACCESS_TOKEN: SECRET },
      respond: () => new Response("unavailable", { status: 503 }),
    });
    return Effect.gen(function* () {
      const sender = yield* ExpoPushSender;
      yield* sender.send([message("ExponentPushToken[a]")]);
      expect(sent[0]?.headers.authorization).toBe(`Bearer ${SECRET}`);
      expect(logs.some((line) => line.includes("Expo push send failed"))).toBe(true);
      expect(logs.join("\n")).not.toContain(SECRET);
    }).pipe(Effect.provide(testLayer), Effect.scoped);
  });

  it.effect("drops a token Expo reports unregistered on the ticket", () => {
    const { removed, testLayer } = harness({
      respond: () =>
        tickets([
          { status: "error", message: "gone", details: { error: "DeviceNotRegistered" } },
          { status: "error", message: "slow down", details: { error: "MessageRateExceeded" } },
        ]),
    });
    return Effect.gen(function* () {
      const sender = yield* ExpoPushSender;
      yield* sender.send([message("ExponentPushToken[gone]"), message("ExponentPushToken[kept]")]);
      expect(removed).toEqual([["ExponentPushToken[gone]"]]);
    }).pipe(Effect.provide(testLayer), Effect.scoped);
  });

  it.effect("checks receipts later and drops tokens they report unregistered", () => {
    const { sent, removed, testLayer } = harness({
      respond: ({ url }) =>
        url.endsWith("/getReceipts")
          ? Response.json({
              data: {
                "ticket-gone": { status: "error", details: { error: "DeviceNotRegistered" } },
                "ticket-ok": { status: "ok" },
              },
            })
          : tickets([
              { status: "ok", id: "ticket-gone" },
              { status: "ok", id: "ticket-ok" },
            ]),
    });
    return Effect.gen(function* () {
      const sender = yield* ExpoPushSender;
      yield* sender.send([message("ExponentPushToken[gone]"), message("ExponentPushToken[ok]")]);
      expect(sent).toHaveLength(1);
      yield* TestClock.adjust(RECEIPT_DELAY);
      expect(sent[1]?.url).toBe("https://exp.host/--/api/v2/push/getReceipts");
      expect(sent[1]?.body).toEqual({ ids: ["ticket-gone", "ticket-ok"] });
      expect(removed).toEqual([["ExponentPushToken[gone]"]]);
    }).pipe(Effect.provide(testLayer), Effect.scoped);
  });

  it.effect("splits a batch Expo refuses for mixing projects and keeps the refused one", () => {
    const ours = ["ExponentPushToken[ours-1]", "ExponentPushToken[ours-2]"];
    const foreign = "ExponentPushToken[foreign]";
    const { sent, removed, logs, testLayer } = harness({
      respond: ({ body }) => {
        const to = (body as ReadonlyArray<{ readonly to: string }>).map((entry) => entry.to);
        if (to.length === 3) {
          return Response.json(
            {
              errors: [
                {
                  code: "PUSH_TOO_MANY_EXPERIENCE_IDS",
                  message: `Found these projects: ${to.join(", ")}`,
                  details: { "@l3/app": ours, "@someone/else": [foreign] },
                },
              ],
            },
            { status: 400 },
          );
        }
        // A refusal names no device Expo dropped; only a ticket's DeviceNotRegistered does.
        return to.includes(foreign)
          ? Response.json({ errors: [{ code: "FORBIDDEN", message: foreign }] }, { status: 403 })
          : tickets([
              { status: "ok", id: "ticket-0" },
              { status: "error", details: { error: "DeviceNotRegistered" } },
            ]);
      },
    });
    return Effect.gen(function* () {
      const sender = yield* ExpoPushSender;
      yield* sender.send([message(ours[0]!), message(foreign), message(ours[1]!)]);
      expect(
        sent.map(({ body }) => (body as ReadonlyArray<{ readonly to: string }>).map((m) => m.to)),
      ).toEqual([[ours[0], foreign, ours[1]], ours, [foreign]]);
      expect(removed).toEqual([[ours[1]]]);
      expect(logs.join("\n")).not.toContain("ExponentPushToken");
    }).pipe(Effect.provide(testLayer), Effect.scoped);
  });

  it.effect("forgets no project when Expo refuses every one of them", () => {
    const { removed, testLayer } = harness({
      respond: ({ body }) => {
        const to = (body as ReadonlyArray<{ readonly to: string }>).map((entry) => entry.to);
        return to.length === 2
          ? Response.json(
              {
                errors: [
                  {
                    code: "PUSH_TOO_MANY_EXPERIENCE_IDS",
                    details: { "@a/app": [to[0]], "@b/app": [to[1]] },
                  },
                ],
              },
              { status: 400 },
            )
          : new Response("bad request", { status: 400 });
      },
    });
    return Effect.gen(function* () {
      const sender = yield* ExpoPushSender;
      yield* sender.send([message("ExponentPushToken[a]"), message("ExponentPushToken[b]")]);
      expect(removed).toEqual([]);
    }).pipe(Effect.provide(testLayer), Effect.scoped);
  });

  it.effect("gives up on a request Expo never answers without failing the caller", () => {
    const { logs, testLayer } = harness({ respond: () => Effect.never });
    return Effect.gen(function* () {
      const sender = yield* ExpoPushSender;
      const fiber = yield* sender.send([message("ExponentPushToken[a]")]).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(fiber);
      expect(logs.some((line) => line.includes("Expo push send failed"))).toBe(true);
    }).pipe(Effect.provide(testLayer), Effect.scoped);
  });
});
