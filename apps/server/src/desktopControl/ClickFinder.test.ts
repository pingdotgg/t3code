import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { SignedHttpError } from "@t3tools/extension-api";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as KevBinding from "../bots/KevBinding.ts";
import * as ServerConfig from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as SignedHttpClient from "../signedHttp/SignedHttpClient.ts";
import * as TandemTelemetry from "../telemetry/TandemTelemetry.ts";
import {
  ClickFinder,
  layer,
  parsePoint,
  tileAround,
  tileToGlobal,
  TRUSPHERE_CLICK_FINDER_PATH,
} from "./ClickFinder.ts";

const SAMPLE_FRAME = { data: "dGVzdA==", width: 1568, height: 656 } as const;
const encoder = new TextEncoder();

const makeSignedClient = (
  baseUrl: Option.Option<string>,
  onExecute: (
    request: Parameters<SignedHttpClient.SignedHttpClient["Service"]["execute"]>[0],
  ) => ReturnType<SignedHttpClient.SignedHttpClient["Service"]["execute"]>,
  availability: () => unknown = () => undefined,
) =>
  Layer.succeed(
    SignedHttpClient.SignedHttpClient,
    SignedHttpClient.SignedHttpClient.of({
      baseUrl: Effect.succeed(baseUrl),
      execute: onExecute,
      json: (_request, schema) =>
        Schema.decodeUnknownEffect(schema as Schema.Decoder<never>)(availability()).pipe(
          Effect.tapError(Effect.logDebug),
          Effect.mapError(
            () => new SignedHttpError({ reason: "invalid-response", message: "Unexpected shape" }),
          ),
        ),
    }),
  );

describe("parsePoint", () => {
  it("reads Holo's point from clean, loose and broken answers", () => {
    expect(parsePoint('{"x": 197, "y": 48}')).toEqual({ x: 197, y: 48 });
    expect(parsePoint("```json\n{ x: 12, y: 999 }\n```")).toEqual({ x: 12, y: 999 });
    expect(parsePoint('{"x":197, 48}')).toEqual({ x: 197, y: 48 });
    expect(parsePoint("nothing here")).toBeUndefined();
    expect(parsePoint('{"x": 1200, "y": 5}')).toBeUndefined();
  });
});

/** This server's real TruSphere binding store, with nobody bound. */
const unbound = KevBinding.layerLive.pipe(
  Layer.provide(ServerSettingsService.layerTest({})),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-click-finder-test-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

describe("ClickFinder routing", () => {
  it.effect("uses the signed-in TruSphere proxy by default when no custom URL is set", () =>
    Effect.gen(function* () {
      const seenPaths: Array<string> = [];
      const signedLayer = makeSignedClient(Option.some("https://api.trusphere.test"), (req) => {
        seenPaths.push(req.path);
        return Effect.succeed({
          status: 200,
          headers: {},
          body: encoder.encode(
            JSON.stringify({ choices: [{ message: { content: '{"x": 321, "y": 654}' } }] }),
          ),
        });
      });

      const testLayer = layer.pipe(
        Layer.provide(ServerSettingsService.layerTest({})),
        Layer.provide(signedLayer),
      );

      const { isConfigured, point } = yield* Effect.gen(function* () {
        const finder = yield* ClickFinder;
        const isConfigured = yield* finder.configured;
        // Screenshots go to TruSphere for clicks only, never ahead of one.
        yield* finder.prefetch(SAMPLE_FRAME);
        expect(seenPaths).toEqual([]);
        const point = yield* finder.locate(SAMPLE_FRAME, "the Send button");
        return { isConfigured, point };
      }).pipe(Effect.provide(testLayer));

      expect(isConfigured).toBe(true);
      expect(point).toEqual({ x: 321, y: 654 });
      expect(seenPaths).toEqual([TRUSPHERE_CLICK_FINDER_PATH]);
    }),
  );

  it.effect(
    "disables the TruSphere proxy when desktopControlClickFinderViaTruSphere is false",
    () =>
      Effect.gen(function* () {
        const signedLayer = makeSignedClient(Option.some("https://api.trusphere.test"), () =>
          Effect.die("should not call TruSphere when toggle is off"),
        );
        const testLayer = layer.pipe(
          Layer.provide(
            ServerSettingsService.layerTest({ desktopControlClickFinderViaTruSphere: false }),
          ),
          Layer.provide(signedLayer),
        );

        const isConfigured = yield* Effect.gen(function* () {
          return yield* (yield* ClickFinder).configured;
        }).pipe(Effect.provide(testLayer));

        expect(isConfigured).toBe(false);
      }),
  );

  it.effect("sends TruSphere nothing for a move, or when the address is only slashes", () =>
    Effect.gen(function* () {
      const signedLayer = makeSignedClient(Option.some("https://api.trusphere.test"), () =>
        Effect.die("no screenshot may reach TruSphere"),
      );
      const locate = (url: string, directOnly: boolean) =>
        Effect.gen(function* () {
          const finder = yield* ClickFinder;
          return yield* Effect.flip(finder.locate(SAMPLE_FRAME, "Send", undefined, directOnly));
        }).pipe(
          Effect.provide(
            layer.pipe(
              Layer.provide(ServerSettingsService.layerTest({ desktopControlClickFinderUrl: url })),
              Layer.provide(signedLayer),
            ),
          ),
        );
      expect((yield* locate("", true)).message).toContain("only clicks");
      for (const url of ["/", " // "]) {
        expect((yield* locate(url, false)).message).toContain("needs a click finder");
      }
    }),
  );

  it.effect(
    "says a silent configured address is offline, and rests its frames until it answers",
    () => {
      let isUp = false;
      let requests = 0;
      const fetch: typeof globalThis.fetch = async () => {
        requests += 1;
        if (!isUp) throw new TypeError("EHOSTUNREACH");
        return new Response(null, { status: 200 });
      };
      const tile = {
        displayId: 1,
        tileId: "whole",
        frameId: "frame-1",
        rect: { x: 0, y: 0, w: 1568, h: 656 },
        width: 1568,
        height: 656,
        capturedAt: 1,
        jpeg: SAMPLE_FRAME.data,
      };
      return Effect.gen(function* () {
        const finder = yield* ClickFinder;
        expect(yield* finder.status).toEqual({ state: "direct" });
        yield* finder.upload(tile);
        yield* finder.upload(tile);
        yield* finder.prefetch(SAMPLE_FRAME);
        expect(requests).toBe(1);
        expect(yield* finder.status).toEqual({ state: "offline" });
        // Someone waits for a click, so it is always tried.
        yield* Effect.flip(finder.locate(SAMPLE_FRAME, "Send"));
        expect(requests).toBe(2);
        isUp = true;
        yield* TestClock.adjust("30 seconds");
        yield* finder.upload(tile);
        expect(yield* finder.tiles(1)).toHaveLength(1);
        expect(yield* finder.status).toEqual({ state: "direct" });
      }).pipe(
        Effect.provide(
          layer.pipe(
            Layer.provide(
              ServerSettingsService.layerTest({
                desktopControlClickFinderUrl: "http://finder.test",
              }),
            ),
          ),
        ),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    },
  );

  it.effect("sends only a click to TruSphere while the configured address is silent", () => {
    const sent: Array<string> = [];
    const events: Parameters<typeof TandemTelemetry.layerTest>[0] = [];
    let isUp = false;
    const answer = '{"choices":[{"message":{"content":"{\\"x\\":1,\\"y\\":2}"}}]}';
    const fetch: typeof globalThis.fetch = async () => {
      if (!isUp) throw new TypeError("EHOSTUNREACH");
      return new Response(answer.replace("1", "7"), { status: 200 });
    };
    const signedLayer = makeSignedClient(
      Option.some("https://api.trusphere.test"),
      ({ path }) => {
        sent.push(path);
        return Effect.succeed({ status: 200, headers: {}, body: encoder.encode(answer) });
      },
      () => ({ success: true, data: { available: true, usage: { people: 1, waiting: 0 } } }),
    );
    const run = <A, E>(viaTruSphere: boolean, use: Effect.Effect<A, E, ClickFinder>) =>
      use.pipe(
        Effect.provide(
          layer.pipe(
            Layer.provide(
              ServerSettingsService.layerTest({
                desktopControlClickFinderUrl: "http://finder.test",
                desktopControlClickFinderViaTruSphere: viaTruSphere,
              }),
            ),
            Layer.provide(signedLayer),
            Layer.provide(TandemTelemetry.layerTest(events)),
          ),
        ),
        Effect.provideService(FetchHttpClient.Fetch, fetch),
      );
    return Effect.gen(function* () {
      const off = yield* run(
        false,
        Effect.flatMap(ClickFinder, (finder) => Effect.flip(finder.locate(SAMPLE_FRAME, "Send"))),
      );
      expect(off.message).toContain("could not be reached");
      yield* run(
        true,
        Effect.gen(function* () {
          const finder = yield* ClickFinder;
          yield* finder.prefetch(SAMPLE_FRAME);
          yield* Effect.flip(finder.locate(SAMPLE_FRAME, "Send", undefined, true));
          expect(sent).toEqual([]);
          events.length = 0;
          expect(yield* finder.locate(SAMPLE_FRAME, "Send")).toEqual({ x: 1, y: 2 });
          expect(sent).toEqual([TRUSPHERE_CLICK_FINDER_PATH]);
          expect(yield* finder.status).toMatchObject({ state: "online", standIn: true });
          isUp = true;
          expect(yield* finder.locate(SAMPLE_FRAME, "Send")).toEqual({ x: 7, y: 2 });
          expect(sent).toHaveLength(1);
          expect(yield* finder.status).toEqual({ state: "direct" });
          expect(events.map(({ properties }) => properties)).toEqual([
            { via: "trusphere", standIn: true, outcome: "found", ms: expect.any(Number) },
            { via: "direct", outcome: "found", ms: expect.any(Number) },
          ]);
        }),
      );
    });
  });

  it.effect("maps TruSphere sign-in errors to a clear ClickFinderError", () =>
    Effect.gen(function* () {
      const signedLayer = makeSignedClient(Option.some("https://api.trusphere.test"), () =>
        Effect.fail(
          new SignedHttpError({
            reason: "sign-in-required",
            message: "Sign in again",
            status: 401,
          }),
        ),
      );
      const testLayer = layer.pipe(
        Layer.provide(ServerSettingsService.layerTest({})),
        Layer.provide(signedLayer),
      );

      const err = yield* Effect.gen(function* () {
        return yield* Effect.flip((yield* ClickFinder).locate(SAMPLE_FRAME, "the Send button"));
      }).pipe(Effect.provide(testLayer));

      expect(err.reason).toContain("refused The Hub's TruSphere sign-in");
    }),
  );

  const usage = (people: number, waiting: number) => ({
    success: true,
    data: { available: true, usage: { people, waiting } },
  });
  const withTruSphere = (signedLayer: ReturnType<typeof makeSignedClient>) =>
    layer.pipe(Layer.provide(ServerSettingsService.layerTest({})), Layer.provide(signedLayer));

  it.effect("tells a click that waits on other people, and only then", () =>
    Effect.gen(function* () {
      const answer = yield* Deferred.make<void>();
      let now = usage(1, 1);
      const signedLayer = makeSignedClient(
        Option.some("https://api.trusphere.test"),
        () =>
          Deferred.await(answer).pipe(
            Effect.as({
              status: 200,
              headers: {},
              body: encoder.encode('{"choices":[{"message":{"content":"{\\"x\\":1,\\"y\\":2}"}}]}'),
            }),
          ),
        () => now,
      );
      yield* Effect.gen(function* () {
        const told: Array<number> = [];
        const click = yield* (yield* ClickFinder)
          .locate(SAMPLE_FRAME, "the Send button", (people) => Effect.sync(() => told.push(people)))
          .pipe(Effect.forkChild);
        // Behind this person's own lookup: nobody else to blame.
        yield* TestClock.adjust("1 second");
        expect(told).toEqual([]);
        now = usage(3, 2);
        yield* TestClock.adjust("2 seconds");
        expect(told).toEqual([3]);
        yield* Deferred.succeed(answer, undefined);
        expect(yield* Fiber.join(click)).toEqual({ x: 1, y: 2 });
      }).pipe(Effect.provide(withTruSphere(signedLayer)));
    }),
  );

  it.effect(
    "turns an unusable click finder URL off instead of sending the screen to TruSphere",
    () =>
      Effect.gen(function* () {
        const signedLayer = makeSignedClient(Option.some("https://api.trusphere.test"), () =>
          Effect.die("a mistyped URL must not send the screen elsewhere"),
        );
        const testLayer = layer.pipe(
          Layer.provide(
            ServerSettingsService.layerTest({ desktopControlClickFinderUrl: "192.168.1.5:8091" }),
          ),
          Layer.provide(signedLayer),
        );
        yield* Effect.gen(function* () {
          const finder = yield* ClickFinder;
          expect(yield* finder.configured).toBe(false);
          expect(yield* finder.status).toEqual({ state: "off" });
          yield* Effect.flip(finder.locate(SAMPLE_FRAME, "the Send button"));
        }).pipe(Effect.provide(testLayer));
      }),
  );

  it.effect("reads as signed out, not set up, without a TruSphere sign-in", () =>
    Effect.gen(function* () {
      const signedLayer = makeSignedClient(Option.some("https://api.trusphere.test"), () =>
        Effect.die("nobody is signed in"),
      );
      yield* Effect.gen(function* () {
        const finder = yield* ClickFinder;
        expect(yield* finder.configured).toBe(false);
        expect(yield* finder.status).toEqual({ state: "signed-out" });
        const error = yield* Effect.flip(finder.locate(SAMPLE_FRAME, "the Send button"));
        expect(error.reason).toContain("sign in to TruSphere");
      }).pipe(Effect.provide(withTruSphere(signedLayer).pipe(Layer.provide(unbound))));
    }),
  );

  it.effect("says in plain words why TruSphere did not answer", () =>
    Effect.gen(function* () {
      let status = 503;
      let code = "CLICK_FINDER_UNAVAILABLE";
      const signedLayer = makeSignedClient(Option.some("https://api.trusphere.test"), () =>
        Effect.succeed({
          status,
          headers: {},
          body: encoder.encode(JSON.stringify({ success: false, code })),
        }),
      );
      yield* Effect.gen(function* () {
        const reason = (yield* ClickFinder).locate(SAMPLE_FRAME, "the Send button").pipe(
          Effect.flip,
          Effect.map((error) => error.reason),
        );
        expect(yield* reason).toContain("offline right now");
        status = 429;
        code = "RATE_LIMITED";
        expect(yield* reason).toContain("too many requests");
        status = 404;
        code = "NOT_FOUND";
        expect(yield* reason).toContain("not turned on");
      }).pipe(Effect.provide(withTruSphere(signedLayer)));
    }),
  );

  it.effect("records how a click went, never what was asked for or the answer's words", () =>
    Effect.gen(function* () {
      const events: Parameters<typeof TandemTelemetry.layerTest>[0] = [];
      const answers = ['{"x": 1, "y": 2}', "I cannot see Alex's button"];
      const signedLayer = makeSignedClient(Option.some("https://api.trusphere.test"), () =>
        Effect.succeed({
          status: 200,
          headers: {},
          body: encoder.encode(
            JSON.stringify({ choices: [{ message: { content: answers.shift() ?? "" } }] }),
          ),
        }),
      );
      yield* Effect.gen(function* () {
        const finder = yield* ClickFinder;
        yield* finder.locate(SAMPLE_FRAME, "Alex's button");
        yield* finder.locate(SAMPLE_FRAME, "Alex's button").pipe(Effect.flip);
      }).pipe(
        Effect.provide(
          withTruSphere(signedLayer).pipe(Layer.provide(TandemTelemetry.layerTest(events))),
        ),
      );
      expect(events).toEqual([
        {
          event: "tandem.click_finder",
          properties: { via: "trusphere", outcome: "found", ms: 0 },
        },
        {
          event: "tandem.click_finder",
          properties: { via: "trusphere", outcome: "failed", reason: "not-found", ms: 0 },
        },
      ]);
    }),
  );

  it.effect("says a click that waited too long was busy, not broken", () =>
    Effect.gen(function* () {
      const signedLayer = makeSignedClient(Option.some("https://api.trusphere.test"), () =>
        Effect.succeed({
          status: 429,
          headers: {},
          body: encoder.encode('{"success":false,"code":"CLICK_FINDER_BUSY"}'),
        }),
      );
      const error = yield* Effect.gen(function* () {
        return yield* Effect.flip((yield* ClickFinder).locate(SAMPLE_FRAME, "the Send button"));
      }).pipe(Effect.provide(withTruSphere(signedLayer)));
      expect(error.reason).toContain("busy with other people's clicks");
    }),
  );

  it.effect("reports how many people are on it, or why it can't", () =>
    Effect.gen(function* () {
      let body: unknown = usage(3, 1);
      const signedLayer = makeSignedClient(
        Option.some("https://api.trusphere.test"),
        () => Effect.die("status never sends a frame"),
        () => body,
      );
      yield* Effect.gen(function* () {
        const { status } = yield* ClickFinder;
        expect(yield* status).toEqual({ state: "online", people: 3, waiting: 1 });
        body = { success: true, data: { available: false, reason: "worker_offline" } };
        expect(yield* status).toEqual({ state: "offline" });
        body = "not what TruSphere sends";
        expect(yield* status).toEqual({ state: "unreachable" });
      }).pipe(Effect.provide(withTruSphere(signedLayer)));
    }),
  );

  it.effect("never sends a listening-stream tile to TruSphere", () =>
    Effect.gen(function* () {
      const sent: Array<string> = [];
      const signedLayer = makeSignedClient(Option.some("https://api.trusphere.test"), (request) => {
        sent.push(request.path);
        return Effect.die("a stream tile must stay on our own network");
      });
      const { jpeg, ...meta } = {
        displayId: 1,
        tileId: "whole",
        frameId: "frame-1",
        rect: { x: 0, y: 0, w: 1568, h: 656 },
        width: 1568,
        height: 656,
        capturedAt: 1,
        jpeg: SAMPLE_FRAME.data,
      };
      const tile = { ...meta, takenAt: 1 };
      yield* Effect.gen(function* () {
        const finder = yield* ClickFinder;
        expect(yield* finder.configured).toBe(true);
        expect(yield* finder.streams).toBe(false);
        yield* finder.upload({ ...meta, jpeg });
        expect(yield* finder.tiles(1)).toEqual([]);
        yield* finder.prefetch(tile);
        expect(yield* finder.locateCached(tile, "the Send button")).toEqual(Option.none());
        yield* finder.endStream;
      }).pipe(Effect.provide(withTruSphere(signedLayer)));
      expect(sent).toEqual([]);
    }),
  );
});

describe("tiles", () => {
  // A 5120x1440 display, as the helper cuts it.
  const left = { id: "left", rect: { x: 0, y: 0, w: 2680, h: 1440 } };
  const right = { id: "right", rect: { x: 2440, y: 0, w: 2680, h: 1440 } };

  it("maps a tile's 0-1000 answer to global display points", () => {
    expect(tileToGlobal({ x: 1728, y: -200 }, right.rect, { x: 500, y: 500 })).toEqual({
      x: 5508,
      y: 520,
    });
  });

  it("looks closer on the tile that holds the point best", () => {
    const tiles = [left, right];
    expect(tileAround(tiles, { x: 2540, y: 700 })?.id).toBe("left");
    expect(tileAround(tiles, { x: 2580, y: 700 })?.id).toBe("right");
    expect(tileAround(tiles, { x: 6000, y: 700 })).toBeUndefined();
  });
});
