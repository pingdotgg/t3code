import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { SignedHttpError } from "@t3tools/extension-api";
import type { SignedHttpRequest } from "@t3tools/extension-api/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import type * as KevBinding from "../bots/KevBinding.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SignedHttpClient from "../signedHttp/SignedHttpClient.ts";
import * as TandemTelemetry from "./TandemTelemetry.ts";
import { TANDEM_EVENTS, type TandemEvent } from "./tandemEvents.ts";

/** What a leak would look like. It must be in nothing the server sends or keeps. */
const MARKER = "tell Alex the launch is off";

interface SentBatch {
  readonly schemaVersion: number;
  readonly installId: string;
  readonly context: Record<string, string>;
  readonly events: ReadonlyArray<{
    readonly id: string;
    readonly event: string;
    readonly boot: string;
    readonly seq: number;
    readonly properties: Record<string, unknown>;
  }>;
}

const DISABLED = new SignedHttpError({
  reason: "refused",
  message: "off",
  status: 503,
  code: "TANDEM_TELEMETRY_DISABLED",
});
const UNREACHABLE = new SignedHttpError({ reason: "unreachable", message: "offline" });

/** Runs `program` against a TruSphere that answers from `remote`, which the program may change. */
const run = <E>(
  program: (input: {
    readonly telemetry: TandemTelemetry.TandemTelemetry["Service"];
    readonly remote: {
      enabled: boolean | SignedHttpError;
      store: SignedHttpError | undefined;
    };
    readonly batches: ReadonlyArray<SentBatch>;
    readonly asks: () => number;
    /** The account each batch was signed for. */
    readonly signedAs: ReadonlyArray<string | undefined>;
    readonly bind: (account: string | null) => Effect.Effect<void>;
    readonly updateSettings: ServerSettings.ServerSettingsService["Service"]["updateSettings"];
  }) => Effect.Effect<void, E>,
  options: {
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
    /** How long a snooze saved before the start still has. */
    readonly snoozeLeft?: Duration.Input;
    readonly env?: Record<string, string>;
    readonly account?: string | null;
    readonly enabled?: boolean | SignedHttpError;
  } = {},
) => {
  const remote: { enabled: boolean | SignedHttpError; store: SignedHttpError | undefined } = {
    enabled: options.enabled ?? true,
    store: undefined,
  };
  const batches: Array<SentBatch> = [];
  const signedAs: Array<string | undefined> = [];
  let asked = 0;
  let account = Option.fromNullishOr(options.account === undefined ? "person-a" : options.account);
  const listeners = new Set<Parameters<KevBinding.KevBinding["Service"]["onAccountChange"]>[0]>();
  const client = SignedHttpClient.SignedHttpClient.of({
    baseUrl: Effect.succeedSome("https://trusphere.example.test"),
    execute: () => Effect.die("unused"),
    json: (request: SignedHttpRequest, schema) =>
      Effect.gen(function* () {
        if (request.method === "GET") {
          asked += 1;
          if (typeof remote.enabled !== "boolean") return yield* remote.enabled;
          return yield* Schema.decodeEffect(schema)({
            success: true,
            data: { enabled: remote.enabled },
          }).pipe(Effect.orDie);
        }
        if (remote.store !== undefined) return yield* remote.store;
        signedAs.push(yield* SignedHttpClient.SigningAccount);
        batches.push(JSON.parse(JSON.stringify(request.json)) as SentBatch);
        return yield* Schema.decodeEffect(schema)({ success: true }).pipe(Effect.orDie);
      }),
  });
  const layer = Layer.effect(
    TandemTelemetry.TandemTelemetry,
    TandemTelemetry.makeWith({
      account: Effect.sync(() => account),
      onAccountChange: (listener) => Effect.sync(() => void listeners.add(listener)),
    }),
  );
  return Effect.gen(function* () {
    const telemetry = yield* TandemTelemetry.TandemTelemetry;
    const { updateSettings } = yield* ServerSettings.ServerSettingsService;
    // The first question and `tandem.started` run on their own fibers.
    yield* TestClock.adjust("1 millis");
    yield* program({
      telemetry,
      remote,
      batches,
      asks: () => asked,
      signedAs,
      updateSettings,
      bind: (next) =>
        Effect.gen(function* () {
          account = Option.fromNullishOr(next);
          yield* Effect.forEach(listeners, (listener) => listener(account, null));
          yield* TestClock.adjust("1 millis");
        }),
    });
  }).pipe(
    Effect.provide(
      layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-tandem-" }),
            ConfigProvider.layer(ConfigProvider.fromUnknown({})),
            Layer.succeed(HostProcess.Environment, options.env ?? {}),
            Layer.succeed(HostProcess.Platform, "darwin"),
            Layer.succeed(HostProcess.Architecture, "arm64"),
            Layer.succeed(SignedHttpClient.SignedHttpClient, client),
            ManagedPolicy.layerTest(undefined),
            Layer.unwrap(
              Effect.map(DateTime.now, (now) =>
                ServerSettings.layerTest({
                  enableDesktopControl: true,
                  ...options.settings,
                  ...(options.snoozeLeft === undefined
                    ? {}
                    : {
                        tandemTelemetrySnoozedUntil: DateTime.formatIso(
                          DateTime.addDuration(now, options.snoozeLeft),
                        ),
                      }),
                }),
              ),
            ),
            FetchHttpClient.layer,
          ),
        ),
      ),
    ),
  );
};

const names = (batches: ReadonlyArray<SentBatch>) =>
  batches.flatMap((batch) => batch.events.map(({ event }) => event));

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("TandemTelemetry", (it) => {
  it.effect("sends what TruSphere expects, numbered within one boot", () =>
    run(({ telemetry, batches, signedAs }) =>
      Effect.gen(function* () {
        yield* telemetry.record("tandem.stop", { how: "escape", bubbles: 2 });
        yield* telemetry.flush;
        assert.deepEqual(names(batches), ["tandem.started", "tandem.stop"]);
        const [batch] = batches;
        assert.equal(batch!.schemaVersion, 1);
        assert.match(batch!.installId, /^[0-9a-f]{64}$/);
        assert.equal(batch!.context.platform, "darwin");
        assert.deepEqual(
          batch!.events.map(({ seq }) => seq),
          [1, 2],
        );
        assert.equal(new Set(batch!.events.map(({ boot }) => boot)).size, 1);
        assert.deepEqual(batch!.events[1]!.properties, { how: "escape", bubbles: 2 });
        assert.deepEqual(signedAs, ["person-a"]);
      }),
    ),
  );

  it.effect("lets no words through, in any field of any event or in the timeline", () =>
    run(({ telemetry, batches }) =>
      Effect.gen(function* () {
        for (const [event, fields] of Object.entries(TANDEM_EVENTS)) {
          const words = Object.fromEntries(
            [...Object.keys(fields), "text", "goal", "title"].map((field) => [field, MARKER]),
          );
          yield* telemetry.record(event as TandemEvent, words);
        }
        yield* telemetry.flush;
        const everything = JSON.stringify(batches) + (yield* telemetry.timeline);
        for (const event of Object.keys(TANDEM_EVENTS)) assert.include(everything, event);
        assert.notInclude(everything, MARKER);
        assert.notInclude(everything, "Alex");
      }),
    ),
  );

  it.effect.each<{
    readonly why: string;
    readonly answer?: boolean | SignedHttpError;
    readonly env?: Record<string, string>;
    readonly account?: null;
  }>([
    { why: "TruSphere says no", answer: false },
    { why: "TruSphere cannot be asked", answer: UNREACHABLE },
    { why: "nobody is signed in", account: null },
    { why: "it runs in CI", env: { CI: "true" } },
  ])("sends nothing while $why, and still keeps the timeline", ({ answer, ...options }) =>
    run(
      ({ telemetry, batches }) =>
        Effect.gen(function* () {
          yield* telemetry.record("tandem.stop", { how: "button" });
          yield* telemetry.flush;
          assert.deepEqual(batches, []);
          assert.include(yield* telemetry.timeline, "tandem.stop");
        }),
      { ...options, enabled: answer ?? true },
    ),
  );

  it.effect("drops the last person's events when another signs in, but not on a renewal", () =>
    run(({ telemetry, batches, signedAs, bind }) =>
      Effect.gen(function* () {
        yield* telemetry.record("tandem.stop", { how: "escape" });
        yield* bind("person-a");
        yield* telemetry.flush;
        assert.deepEqual(names(batches), ["tandem.started", "tandem.stop"]);

        yield* telemetry.record("tandem.stop", { how: "button" });
        yield* bind("person-b");
        assert.equal(yield* telemetry.timeline, "");
        yield* telemetry.record("tandem.stop", { how: "shortcut" });
        yield* telemetry.flush;
        assert.deepEqual(
          batches[1]!.events.map(({ properties }) => properties),
          [{ how: "shortcut" }],
        );
        assert.deepEqual(signedAs, ["person-a", "person-b"]);
      }),
    ),
  );

  it.effect("stops and forgets its queue when TruSphere says collection was turned off", () =>
    run(({ telemetry, remote, batches, asks }) =>
      Effect.gen(function* () {
        remote.store = DISABLED;
        yield* telemetry.record("tandem.stop", { how: "escape" });
        yield* telemetry.flush;
        remote.store = undefined;
        yield* telemetry.record("tandem.stop", { how: "button" });
        yield* telemetry.flush;
        assert.deepEqual(batches, []);

        // The hourly question turns it on again.
        const before = asks();
        yield* TestClock.adjust("1 hour");
        assert.isAbove(asks(), before);
        yield* telemetry.record("tandem.stop", { how: "shortcut" });
        yield* telemetry.flush;
        assert.deepEqual(
          batches.flatMap((batch) => batch.events.map(({ properties }) => properties)),
          [{ how: "shortcut" }],
        );
      }),
    ),
  );

  it.effect("keeps a batch TruSphere could not take, with the same ids", () =>
    run(({ telemetry, remote, batches }) =>
      Effect.gen(function* () {
        remote.store = UNREACHABLE;
        yield* telemetry.record("tandem.stop", { how: "escape" });
        yield* telemetry.flush;
        assert.deepEqual(batches, []);
        remote.store = undefined;
        yield* TestClock.adjust("1 minute");
        assert.deepEqual(names(batches), ["tandem.started", "tandem.stop"]);
      }),
    ),
  );

  it.effect("collects whatever The Hub's own telemetry level is", () =>
    run(
      ({ telemetry, batches }) =>
        Effect.gen(function* () {
          yield* telemetry.record("tandem.stop", { how: "escape" });
          yield* telemetry.flush;
          assert.deepEqual(names(batches), ["tandem.started", "tandem.stop"]);
          assert.isTrue(yield* telemetry.collecting);
        }),
      {
        settings: { telemetryTier: "off" },
        env: {
          DO_NOT_TRACK: "1",
          T3CODE_TELEMETRY_ENABLED: "false",
          T3CODE_TELEMETRY_TIER: "off",
        },
      },
    ),
  );

  it.effect("sends nothing while Tandem is off, and announces itself once it is on", () =>
    run(
      ({ telemetry, batches, updateSettings }) =>
        Effect.gen(function* () {
          yield* telemetry.record("tandem.stop", { how: "escape" });
          yield* telemetry.flush;
          assert.deepEqual(batches, []);
          yield* updateSettings({ enableDesktopControl: true });
          yield* TestClock.adjust("1 millis");
          yield* telemetry.flush;
          assert.deepEqual(names(batches), ["tandem.started"]);
        }),
      { settings: { enableDesktopControl: false } },
    ),
  );

  it.effect("keeps a catalog model's name and no other", () =>
    run(({ telemetry }) =>
      Effect.gen(function* () {
        for (const model of ["gpt-6-sol", "custom:Alex", "private/deployment"]) {
          yield* telemetry.record("tandem.decision", { model });
        }
        const timeline = yield* telemetry.timeline;
        assert.include(timeline, "gpt-6-sol");
        assert.notInclude(timeline, "Alex");
        assert.notInclude(timeline, "private");
      }),
    ),
  );

  it.effect("two clients that snooze together set one end and send one marker", () =>
    run(({ telemetry, batches }) =>
      Effect.gen(function* () {
        yield* Effect.all([telemetry.setSnoozed(true), telemetry.setSnoozed(true)], {
          concurrency: "unbounded",
        });
        yield* telemetry.flush;
        assert.deepEqual(names(batches), ["tandem.started", "tandem.snoozed"]);
      }),
    ),
  );

  it.effect("a snooze outlives settings that are lost while the server runs", () =>
    run(({ telemetry, batches, updateSettings }) =>
      Effect.gen(function* () {
        yield* telemetry.setSnoozed(true);
        // What a malformed file reads as.
        yield* updateSettings({ tandemTelemetrySnoozedUntil: null });
        yield* telemetry.record("tandem.stop", { how: "escape" });
        yield* telemetry.flush;
        assert.deepEqual(names(batches), ["tandem.started", "tandem.snoozed"]);
      }),
    ),
  );

  it.effect("a snooze says so, stays quiet for 24 hours and ends by itself", () =>
    run(({ telemetry, batches }) =>
      Effect.gen(function* () {
        yield* telemetry.record("tandem.stop", { how: "escape" });
        yield* telemetry.setSnoozed(true);
        yield* telemetry.record("tandem.stop", { how: "button" });
        yield* TestClock.adjust("23 hours");
        // Asking again neither extends it nor announces it twice.
        yield* telemetry.setSnoozed(true);
        yield* telemetry.record("tandem.stop", { how: "button" });
        yield* telemetry.flush;
        assert.deepEqual(names(batches), ["tandem.started", "tandem.stop", "tandem.snoozed"]);
        assert.deepEqual(batches.flatMap((batch) => batch.events).at(-1)!.properties, {});
        assert.include(yield* telemetry.timeline, "button");
        assert.isTrue(yield* telemetry.collecting);

        yield* TestClock.adjust("1 hour");
        yield* telemetry.record("tandem.stop", { how: "shortcut" });
        yield* telemetry.flush;
        const sent = batches.flatMap((batch) => batch.events);
        assert.deepEqual(sent.at(-1)!.properties, { how: "shortcut" });
        // No gap in the numbers, so the pause does not count as lost events.
        assert.deepEqual(
          sent.map(({ seq }) => seq),
          [1, 2, 3, 4],
        );
      }),
    ),
  );

  it.effect("a snooze can be ended early", () =>
    run(({ telemetry, batches }) =>
      Effect.gen(function* () {
        yield* telemetry.setSnoozed(true);
        yield* telemetry.setSnoozed(false);
        yield* telemetry.record("tandem.stop", { how: "escape" });
        yield* telemetry.flush;
        assert.deepEqual(names(batches), ["tandem.started", "tandem.snoozed", "tandem.stop"]);
      }),
    ),
  );

  it.effect("a server started during a snooze waits for its end", () =>
    run(
      ({ telemetry, batches }) =>
        Effect.gen(function* () {
          yield* telemetry.record("tandem.stop", { how: "escape" });
          yield* telemetry.flush;
          assert.deepEqual(batches, []);
          yield* TestClock.adjust("2 hours");
          yield* telemetry.record("tandem.stop", { how: "button" });
          yield* telemetry.flush;
          assert.deepEqual(names(batches), ["tandem.started", "tandem.stop"]);
        }),
      { snoozeLeft: "90 minutes" },
    ),
  );

  it.effect("no saved end can pause it for longer than a snooze", () =>
    run(
      ({ telemetry, batches }) =>
        Effect.gen(function* () {
          yield* telemetry.record("tandem.stop", { how: "escape" });
          yield* telemetry.flush;
          assert.deepEqual(names(batches), ["tandem.started", "tandem.stop"]);
        }),
      { snoozeLeft: "25 hours" },
    ),
  );

  it.effect("keeps 15 minutes of timeline", () =>
    run(({ telemetry }) =>
      Effect.gen(function* () {
        yield* telemetry.record("tandem.stop", { how: "escape" });
        yield* TestClock.adjust("14 minutes");
        yield* telemetry.record("tandem.stop", { how: "button" });
        assert.include(yield* telemetry.timeline, "escape");
        yield* TestClock.adjust("2 minutes");
        const timeline = yield* telemetry.timeline;
        assert.notInclude(timeline, "escape");
        assert.include(timeline, "button");
      }),
    ),
  );
});
