import { assert, it } from "@effect/vitest";

import { DEFAULT_CORE_THEME_STATE, type CoreThemeState } from "./CoreThemes.ts";
import {
  adoptDefaults,
  defaultThemeGeneration,
  type DefaultThemeSettings,
} from "./defaultTheme.ts";

// A published single-appearance theme, as apps/web's useDefaultTheme tests use.
const state: CoreThemeState = {
  ...DEFAULT_CORE_THEME_STATE,
  appearanceMode: "light",
  environmentThemes: [
    { id: "nightfall", label: "Nightfall", appearance: "dark", colors: { canvas: "#1a1b26" } },
  ],
};
const none: DefaultThemeSettings = {
  defaultTheme: "",
  defaultThemeSetAt: "",
  defaultAppearance: "",
  defaultAppearanceSetAt: "",
};
const neverApplied = () => null;

it("applies an environment's default theme once, recording apps/web's generation", () => {
  const settings = {
    ...none,
    defaultTheme: "nightfall",
    defaultThemeSetAt: "2026-11-13T10:00:00.000Z",
  };
  const adoption = adoptDefaults(state, settings, "env-1", neverApplied);
  assert.deepStrictEqual(adoption.patch, {
    appearanceMode: "dark",
    preference: "nightfall",
    halves: { light: null, dark: null },
  });
  assert.deepStrictEqual(adoption.applied, [
    {
      key: "t3code:default-theme-applied:v2:env-1",
      generation: defaultThemeGeneration("nightfall", "2026-11-13T10:00:00.000Z"),
    },
  ]);
});

it("a default apps/web already applied is not applied again, so the user's override holds", () => {
  const settings = {
    ...none,
    defaultTheme: "nightfall",
    defaultThemeSetAt: "2026-11-13T10:00:00.000Z",
    defaultAppearance: "light" as const,
    defaultAppearanceSetAt: "2026-11-13T09:00:00.000Z",
  };
  const applied = new Map([
    ["t3code:default-theme-applied:v2:env-1", "nightfall@2026-11-13T10:00:00.000Z"],
    ["t3code:default-appearance-applied:v1:env-1", "light@2026-11-13T09:00:00.000Z"],
  ]);
  assert.deepStrictEqual(
    adoptDefaults(state, settings, "env-1", (key) => applied.get(key) ?? null),
    { patch: {}, applied: [] },
  );
});

it("a newer single-appearance theme keeps its mode, as apps/web", () => {
  const adoption = adoptDefaults(
    state,
    {
      defaultTheme: "nightfall",
      defaultThemeSetAt: "2026-11-13T10:00:00.000Z",
      defaultAppearance: "light",
      defaultAppearanceSetAt: "2026-11-13T09:00:00.000Z",
    },
    "env-1",
    neverApplied,
  );
  assert.strictEqual(adoption.patch.preference, "nightfall");
  assert.strictEqual(adoption.patch.appearanceMode, "dark");
});

it("a theme that doesn't resolve yet waits; the stock theme keeps the adopted mode", () => {
  const late = {
    ...none,
    defaultTheme: "unpublished",
    defaultThemeSetAt: "2026-11-13T10:00:00.000Z",
  };
  assert.deepStrictEqual(adoptDefaults(state, late, "env-1", neverApplied).applied, []);
  const stock = adoptDefaults(
    state,
    {
      ...none,
      defaultThemeSetAt: "2026-11-13T10:00:00.000Z",
      defaultAppearance: "dark",
      defaultAppearanceSetAt: "2026-11-13T09:00:00.000Z",
    },
    "env-1",
    neverApplied,
  );
  assert.strictEqual(stock.patch.preference, "dark");
  assert.strictEqual(stock.patch.appearanceMode, "dark");
});
