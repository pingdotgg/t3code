import { ClientSettingsSchema, DEFAULT_CLIENT_SETTINGS, EnvironmentId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { makeDeviceStores } from "./SettingsCoreApi.ts";

const CLIENT_SETTINGS = "t3code:client-settings:v1";
const KEYS = [
  CLIENT_SETTINGS,
  "t3code:typography-advanced",
  "t3code.hiddenNavigationEntries",
  "t3code:voice-audio-grant:v1",
  "t3code:voice-audio-grant:v1:saved:grant-cloud",
  "t3code:voice-cleanup-grant:v1",
];
const encodeClientSettings = Schema.encodeSync(Schema.fromJsonString(ClientSettingsSchema));

/** apps/web's localStorage holding only `entries`, for the test's scope. */
const seeded = (entries: Readonly<Record<string, string>>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      for (const key of KEYS) window.localStorage.removeItem(key);
      for (const [key, value] of Object.entries(entries)) window.localStorage.setItem(key, value);
    }),
    () => Effect.sync(() => KEYS.forEach((key) => window.localStorage.removeItem(key))),
  );

const first = <A>(stream: Stream.Stream<A>) =>
  Stream.runHead(stream).pipe(Effect.map(Option.getOrThrow));

it.live("client settings apps/web saved apply unchanged, as it writes them", () =>
  Effect.gen(function* () {
    const saved = {
      ...DEFAULT_CLIENT_SETTINGS,
      wordWrap: false,
      timestampFormat: "24-hour" as const,
      chatWidth: "wide" as const,
    };
    yield* seeded({ [CLIENT_SETTINGS]: encodeClientSettings(saved) });
    const stores = yield* makeDeviceStores;
    assert.deepStrictEqual(yield* first(stores.clientSettings), saved);
  }).pipe(Effect.scoped),
);

it.live("saved client settings this build can't read are kept, as apps/web keeps them", () =>
  Effect.gen(function* () {
    yield* seeded({ [CLIENT_SETTINGS]: '{"wordWrap":"invalid"}' });
    const stores = yield* makeDeviceStores;
    yield* stores.updateClientSettings({ timestampFormat: "12-hour" });
    assert.strictEqual(window.localStorage.getItem(CLIENT_SETTINGS), '{"wordWrap":"invalid"}');
    assert.strictEqual((yield* first(stores.clientSettings)).timestampFormat, "12-hour");
  }).pipe(Effect.scoped),
);

it.live("device preferences and voice consent apps/web saved apply unchanged", () =>
  Effect.gen(function* () {
    yield* seeded({
      "t3code:typography-advanced": "true",
      "t3code.hiddenNavigationEntries": JSON.stringify(["issues", "usage"]),
      // A cloud choice whose key was saved, so it counts; the previous one no longer applies.
      "t3code:voice-audio-grant:v1": JSON.stringify({
        pending: {
          id: "grant-cloud",
          destination: { kind: "cloud", provider: "openai", environmentId: "studio" },
        },
        previous: { id: "grant-env", destination: { kind: "environment", environmentId: "desk" } },
      }),
      "t3code:voice-audio-grant:v1:saved:grant-cloud": "true",
      "t3code:voice-cleanup-grant:v1": JSON.stringify("grant-cleanup"),
    });
    const preferences = yield* first((yield* makeDeviceStores).devicePreferences);
    assert.isTrue(preferences.typographyAdvanced);
    assert.deepStrictEqual(preferences.hiddenNavigationEntries, ["issues", "usage"]);
    assert.strictEqual(preferences.voiceDestination, "cloud");
    assert.strictEqual(preferences.voiceCloudProvider, "openai");
    assert.strictEqual(preferences.voiceEnvironmentId, EnvironmentId.make("studio"));
    assert.isTrue(preferences.voiceCleanupEnabled);
  }).pipe(Effect.scoped),
);

it.live("a pending cloud voice choice apps/web never saved a key for leaves the previous one", () =>
  Effect.gen(function* () {
    yield* seeded({
      "t3code:voice-audio-grant:v1": JSON.stringify({
        pending: {
          id: "grant-cloud",
          destination: { kind: "cloud", provider: "openai", environmentId: "studio" },
        },
        previous: { id: "grant-env", destination: { kind: "environment", environmentId: "desk" } },
      }),
    });
    const preferences = yield* first((yield* makeDeviceStores).devicePreferences);
    assert.strictEqual(preferences.voiceDestination, "environment");
    assert.strictEqual(preferences.voiceEnvironmentId, EnvironmentId.make("desk"));
  }).pipe(Effect.scoped),
);
