import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { ServerConfig } from "./ServerConfig.ts";
import { serverConfig } from "../../testkit/fixtures/ServerConfig.ts";
import {
  followAgentSidebarRowLayout,
  followDefaultTheme,
  makeDeviceStores,
  retryThemeRead,
} from "./SettingsCoreApi.ts";

const THEME_KEY = "t3code:default-theme-applied:v2:local";
const KEYS = [
  THEME_KEY,
  "t3code:default-appearance-applied:v1:local",
  "t3code:theme",
  "t3code:theme-appearance-mode",
  "t3code:theme-halves:v1",
  "t3code:client-settings:v1",
];
const SET_AT = "2026-11-13T10:00:00.000Z";

const fresh = (entries: Readonly<Record<string, string>>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      for (const key of KEYS) window.localStorage.removeItem(key);
      for (const [key, value] of Object.entries(entries)) window.localStorage.setItem(key, value);
    }),
    () => Effect.sync(() => KEYS.forEach((key) => window.localStorage.removeItem(key))),
  );

const serverDefault = Layer.succeed(ServerConfig, {
  config: Stream.make(
    serverConfig({
      settings: {
        defaultTheme: "grove",
        defaultThemeSetAt: SET_AT,
        defaultAppearance: "dark",
        defaultAppearanceSetAt: SET_AT,
      },
    }),
  ).pipe(Stream.concat(Stream.never)),
});

/** The device's theme once adoption applied the server's default mode. */
const adopted = Effect.gen(function* () {
  const { themeRef, updateThemeState } = yield* makeDeviceStores;
  yield* followDefaultTheme(themeRef, updateThemeState).pipe(Effect.provide(serverDefault));
  return yield* SubscriptionRef.changes(themeRef).pipe(
    Stream.filter((state) => state.appearanceMode === "dark"),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );
});

it.live("the environment's default theme applies once and is recorded under apps/web's key", () =>
  Effect.gen(function* () {
    yield* fresh({ "t3code:theme": "system" });
    assert.strictEqual((yield* adopted).preference, "grove");
    assert.strictEqual(window.localStorage.getItem(THEME_KEY), `grove@${SET_AT}`);
    assert.strictEqual(window.localStorage.getItem("t3code:theme"), "grove");
  }).pipe(Effect.scoped),
);

it.live("a default apps/web already applied stays overridden by the user's own theme", () =>
  Effect.gen(function* () {
    yield* fresh({ "t3code:theme": "ocean", [THEME_KEY]: `grove@${SET_AT}` });
    // The mode, set at the same time but never applied here, still applies.
    assert.strictEqual((yield* adopted).preference, "ocean");
    assert.strictEqual(window.localStorage.getItem("t3code:theme"), "ocean");
  }).pipe(Effect.scoped),
);

const LAYOUT_SET_AT = "2026-01-01T10:00:00.000Z";
const agentLayout = { top: ["title"], hidden: ["time"] };

it.live(
  "an agent's sidebar row layout applies once from any machine, then a local edit wins, as apps/web (#45791)",
  () =>
    Effect.gen(function* () {
      yield* fresh({});
      const stores = yield* makeDeviceStores;
      yield* followAgentSidebarRowLayout(
        Stream.make([
          { settings: { defaultSidebarRowLayout: {}, defaultSidebarRowLayoutSetAt: "" } },
          {
            settings: {
              defaultSidebarRowLayout: agentLayout,
              defaultSidebarRowLayoutSetAt: LAYOUT_SET_AT,
            },
          },
        ]).pipe(Stream.concat(Stream.never)),
        stores,
      );
      const adopted = yield* stores.clientSettings.pipe(
        Stream.filter((client) => client.sidebarRowLayoutSetAt === LAYOUT_SET_AT),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.deepStrictEqual(adopted.sidebarRowLayout, agentLayout);
      yield* stores.updateClientSettings({ sidebarRowLayout: {} });
      const edited = Option.getOrThrow(yield* Stream.runHead(stores.clientSettings));
      assert.deepStrictEqual(edited.sidebarRowLayout, {});
      assert.isTrue(edited.sidebarRowLayoutSetAt > LAYOUT_SET_AT);
    }).pipe(Effect.scoped),
);

it.live(
  "a theme read that failed at startup is tried again on the next frame, as apps/web (#56652)",
  () =>
    Effect.gen(function* () {
      yield* fresh({ "t3code:theme": "dark", "t3code:theme-appearance-mode": "dark" });
      const getItem = Storage.prototype.getItem;
      let failing = true;
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          Storage.prototype.getItem = function (this: Storage, key: string) {
            if (failing) throw new DOMException("Storage is busy", "SecurityError");
            return getItem.call(this, key);
          };
        }),
        () => Effect.sync(() => (Storage.prototype.getItem = getItem)),
      );
      const { themeRef, themeReadFailed } = yield* makeDeviceStores;
      assert.isTrue(themeReadFailed);
      assert.notStrictEqual((yield* SubscriptionRef.get(themeRef)).preference, "dark");
      failing = false;
      yield* retryThemeRead(themeRef);
      const recovered = yield* SubscriptionRef.changes(themeRef).pipe(
        Stream.filter((state) => state.preference === "dark"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.strictEqual(recovered.appearanceMode, "dark");
    }).pipe(Effect.scoped),
);
