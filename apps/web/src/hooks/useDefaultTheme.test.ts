import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

const server = vi.hoisted(() => ({
  settings: null as unknown as import("effect/reactivity").Atom.Writable<ServerSettings>,
}));
vi.mock(import("../state/server"), async () => {
  const { Atom } = await import("effect/reactivity");
  const { DEFAULT_SERVER_SETTINGS } = await import("@t3tools/contracts");
  server.settings = Atom.make<ServerSettings>(DEFAULT_SERVER_SETTINGS);
  const nightfall = {
    id: "nightfall",
    name: "Nightfall",
    appearance: "dark",
    canvas: "#1a1b26",
    accent: "#7aa2f7",
  } as const;
  return {
    themeServerSettingsAtom: server.settings,
    themeServerEnvironmentThemesAtom: Atom.make([nightfall]),
  } as never;
});
vi.mock(import("../state/primaryEnvironment"), async () => {
  const { Atom } = await import("effect/reactivity");
  return { localEnvironmentIdAtom: Atom.make("env-1") } as never;
});

import { appAtomRegistry } from "../rpc/atomRegistry";
import { THEME_APPEARANCE_MODE_STORAGE_KEY } from "../themePalette";
import {
  defaultThemeGeneration,
  defaultThemeToApply,
  startDefaultThemeAdoption,
  themeSetsOwnMode,
} from "./useDefaultTheme";
import { getThemeSnapshot, refreshTheme } from "./useTheme";

const BASE = {
  environmentId: "env-1",
  defaultTheme: "nightfall",
  defaultThemeSetAt: "2026-08-28T00:00:00.000Z",
  appliedGeneration: null,
  resolves: true,
} as const;

describe("default theme adoption", () => {
  it("does not replay a generation it already applied", () => {
    const generation = defaultThemeGeneration(BASE.defaultTheme, BASE.defaultThemeSetAt);
    expect(defaultThemeToApply({ ...BASE, appliedGeneration: generation })).toBe(null);
  });

  it("applies the same theme again when the environment re-sets it", () => {
    const applied = defaultThemeGeneration(BASE.defaultTheme, "2026-08-28T00:00:00.000Z");
    const next = defaultThemeToApply({
      ...BASE,
      defaultThemeSetAt: "2026-08-29T00:00:00.000Z",
      appliedGeneration: applied,
    });
    expect(next).not.toBe(null);
    expect(next).not.toBe(applied);
  });

  it("applies the stock theme only when the environment set it", () => {
    expect(defaultThemeToApply({ ...BASE, defaultTheme: "", defaultThemeSetAt: "" })).toBe(null);
    expect(defaultThemeToApply({ ...BASE, defaultTheme: "" })).not.toBe(null);
  });
});

it("lets a theme set its own mode only when no mode was set with it or after it", () => {
  const theme = "2026-11-13T10:00:00.000Z";
  const set = (defaultAppearance: string, defaultAppearanceSetAt: string) =>
    themeSetsOwnMode({ defaultThemeSetAt: theme, defaultAppearance, defaultAppearanceSetAt });
  expect(set("", "")).toBe(true);
  expect(set("dark", "2026-11-13T09:00:00.000Z")).toBe(true);
  expect(set("dark", theme)).toBe(false);
  expect(set("light", "2026-11-13T11:00:00.000Z")).toBe(false);
});

describe("adopting both defaults together", () => {
  const stubWindowStorage = (
    initialAppearance: "light" | "dark",
    setItem?: (store: Map<string, string>, key: string, value: string) => void,
  ) => {
    const store = new Map<string, string>([[THEME_APPEARANCE_MODE_STORAGE_KEY, initialAppearance]]);
    vi.stubGlobal("window", {
      addEventListener: () => {},
      removeEventListener: () => {},
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) =>
          setItem ? setItem(store, key, value) : store.set(key, value),
        removeItem: (key: string) => store.delete(key),
      },
    });
    refreshTheme();
  };

  const adopt = (
    defaults: Pick<
      ServerSettings,
      "defaultTheme" | "defaultThemeSetAt" | "defaultAppearance" | "defaultAppearanceSetAt"
    >,
    initialAppearance: "light" | "dark" = "light",
  ) => {
    stubWindowStorage(initialAppearance);
    appAtomRegistry.set(server.settings, { ...DEFAULT_SERVER_SETTINGS, ...defaults });
    const stop = startDefaultThemeAdoption();
    try {
      const { theme, appearanceMode } = getThemeSnapshot();
      return { theme, appearanceMode };
    } finally {
      stop();
      vi.unstubAllGlobals();
    }
  };

  it("a newer single-appearance theme keeps its mode", () => {
    expect(
      adopt({
        defaultTheme: "nightfall",
        defaultThemeSetAt: "2026-11-13T10:00:00.000Z",
        defaultAppearance: "light",
        defaultAppearanceSetAt: "2026-11-13T09:00:00.000Z",
      }),
    ).toEqual({ theme: "nightfall", appearanceMode: "dark" });
  });

  it("a newer mode wins over a single-appearance theme", () => {
    expect(
      adopt(
        {
          defaultTheme: "nightfall",
          defaultThemeSetAt: "2026-11-13T09:00:00.000Z",
          defaultAppearance: "light",
          defaultAppearanceSetAt: "2026-11-13T10:00:00.000Z",
        },
        "dark",
      ),
    ).toEqual({ theme: "nightfall", appearanceMode: "light" });
  });

  it("the stock theme takes the mode set with it", () => {
    expect(
      adopt({
        defaultTheme: "",
        defaultThemeSetAt: "2026-11-13T09:00:00.000Z",
        defaultAppearance: "dark",
        defaultAppearanceSetAt: "2026-11-13T09:00:00.000Z",
      }),
    ).toEqual({ theme: "dark", appearanceMode: "dark" });
  });

  it("defers theme adoption when persisting the mode generation fails", () => {
    let failOnce = true;
    stubWindowStorage("light", (store, key, value) => {
      if (failOnce && key.startsWith("t3code:default-appearance-applied:v1:")) {
        failOnce = false;
        throw new Error("storage write failed");
      }
      store.set(key, value);
    });
    const initialTheme = getThemeSnapshot().theme;
    appAtomRegistry.set(server.settings, {
      ...DEFAULT_SERVER_SETTINGS,
      defaultTheme: "nightfall",
      defaultThemeSetAt: "2026-11-13T10:00:00.000Z",
      defaultAppearance: "light",
      defaultAppearanceSetAt: "2026-11-13T09:00:00.000Z",
    });
    try {
      const stopFirst = startDefaultThemeAdoption();
      try {
        expect(getThemeSnapshot().theme).toBe(initialTheme);
      } finally {
        stopFirst();
      }
      const stopRetry = startDefaultThemeAdoption();
      try {
        const { theme, appearanceMode } = getThemeSnapshot();
        expect({ theme, appearanceMode }).toEqual({
          theme: "nightfall",
          appearanceMode: "dark",
        });
      } finally {
        stopRetry();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
