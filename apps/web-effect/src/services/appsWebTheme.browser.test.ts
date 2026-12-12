import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { readThemeState } from "./SettingsCoreApi.ts";

const KEYS = [
  "t3code:theme",
  "t3code:theme-appearance-mode",
  "t3code:theme-follow-system",
  "t3code:theme-halves:v1",
  "t3code:themes:v1",
  "t3code:environment-themes:v1",
];

/** apps/web's localStorage holding only `entries`, for the test's scope. */
const seeded = (entries: Readonly<Record<string, string>>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      for (const key of KEYS) window.localStorage.removeItem(key);
      for (const [key, value] of Object.entries(entries)) window.localStorage.setItem(key, value);
    }),
    () => Effect.sync(() => KEYS.forEach((key) => window.localStorage.removeItem(key))),
  );

const custom = {
  id: "custom-dusk",
  label: "Dusk",
  appearance: "dark",
  colors: { canvas: "#101018" },
};

it.live("the theme, mode, halves and custom themes apps/web saved apply unchanged", () =>
  Effect.gen(function* () {
    yield* seeded({
      "t3code:theme": "custom-dusk",
      "t3code:theme-appearance-mode": "dark",
      "t3code:theme-halves:v1": JSON.stringify({ light: "grove", dark: "custom-dusk" }),
      "t3code:themes:v1": JSON.stringify([custom]),
    });
    const state = readThemeState();
    assert.strictEqual(state.preference, "custom-dusk");
    assert.strictEqual(state.appearanceMode, "dark");
    assert.deepStrictEqual(state.halves, { light: "grove", dark: "custom-dusk" });
    assert.deepStrictEqual(
      state.customThemes.map((theme) => theme.id),
      ["custom-dusk"],
    );
  }).pipe(Effect.scoped),
);

it.live("theme ids older apps/web builds saved resolve to today's built-ins, as apps/web", () =>
  Effect.gen(function* () {
    yield* seeded({
      "t3code:theme": "t3-grove",
      "t3code:theme-halves:v1": JSON.stringify({ light: "t3-ocean", dark: "t3-iris" }),
    });
    const state = readThemeState();
    assert.strictEqual(state.preference, "grove");
    assert.deepStrictEqual(state.halves, { light: "ocean", dark: "iris" });
  }).pipe(Effect.scoped),
);

it.live("apps/web's legacy dark T3 Chat theme opens as T3 Chat in dark mode", () =>
  Effect.gen(function* () {
    yield* seeded({ "t3code:theme": "t3-chat-dark" });
    const state = readThemeState();
    assert.strictEqual(state.preference, "t3-chat");
    assert.strictEqual(state.appearanceMode, "dark");
  }).pipe(Effect.scoped),
);

it.live("the older follow-system flag decides the mode when no mode was saved, as apps/web", () =>
  Effect.gen(function* () {
    yield* seeded({ "t3code:theme": "light", "t3code:theme-follow-system": "true" });
    assert.strictEqual(readThemeState().appearanceMode, "system");
    yield* seeded({ "t3code:theme": "system", "t3code:theme-follow-system": "false" });
    assert.strictEqual(readThemeState().appearanceMode, "light");
    yield* seeded({ "t3code:theme": "dark" });
    assert.strictEqual(readThemeState().appearanceMode, "dark");
  }).pipe(Effect.scoped),
);
