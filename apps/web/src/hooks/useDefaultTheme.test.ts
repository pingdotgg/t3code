import {
  DEFAULT_SERVER_SETTINGS,
  type ManagedPolicyTheme,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

const server = vi.hoisted(() => ({
  settings: null as unknown as import("effect/reactivity").Atom.Writable<ServerSettings>,
  policy: null as unknown as import("effect/reactivity").Atom.Writable<
    { organization: string; ui: { theme: ManagedPolicyTheme } } | undefined
  >,
  live: null as unknown as import("effect/reactivity").Atom.Writable<boolean>,
}));
vi.mock(import("../state/server"), async () => {
  const { Atom } = await import("effect/reactivity");
  const { DEFAULT_SERVER_SETTINGS } = await import("@t3tools/contracts");
  server.settings = Atom.make<ServerSettings>(DEFAULT_SERVER_SETTINGS);
  server.policy = Atom.make(undefined) as never;
  server.live = Atom.make(true);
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
    globalManagedPolicyAtom: server.policy,
    globalConfigIsLiveAtom: server.live,
    globalPolicyThemeAtom: Atom.make((get) => get(server.policy)?.ui.theme),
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
import { getThemeSnapshot, refreshTheme, setTheme } from "./useTheme";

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
    setItem?: (store: Map<string, string>, key: string, value: string) => void,
  ) => {
    const store = new Map<string, string>([[THEME_APPEARANCE_MODE_STORAGE_KEY, "light"]]);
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
  ) => {
    stubWindowStorage();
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

  it.each([
    {
      name: "a newer single-appearance theme keeps its mode",
      defaultTheme: "nightfall",
      defaultAppearance: "light" as const,
      defaultAppearanceSetAt: "2026-11-13T09:00:00.000Z",
      expected: { theme: "nightfall", appearanceMode: "dark" },
    },
    {
      name: "the stock theme takes the mode set with it",
      defaultTheme: "",
      defaultAppearance: "dark" as const,
      defaultAppearanceSetAt: "2026-11-13T10:00:00.000Z",
      expected: { theme: "dark", appearanceMode: "dark" },
    },
  ])("$name", ({ expected, name: _name, ...defaults }) => {
    expect(adopt({ ...defaults, defaultThemeSetAt: "2026-11-13T10:00:00.000Z" })).toEqual(expected);
  });

  it("defers theme adoption when persisting the mode generation fails", () => {
    let failOnce = true;
    stubWindowStorage((store, key, value) => {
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
      defaultAppearance: "light" as const,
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

  it("adopts an unlocked policy theme once per organization", () => {
    stubWindowStorage();
    appAtomRegistry.set(server.settings, DEFAULT_SERVER_SETTINGS);
    const switchTo = (organization: string, id: string) =>
      appAtomRegistry.set(server.policy, {
        organization,
        ui: {
          theme: {
            value: { id, name: id, appearance: "dark", canvas: "#1a1b26", accent: "#7aa2f7" },
            locked: false,
          },
        },
      });
    const stop = startDefaultThemeAdoption();
    try {
      setTheme("light");
      appAtomRegistry.set(server.live, false);
      switchTo("Alpha", "stale");
      expect(getThemeSnapshot().theme).toBe("light");
      appAtomRegistry.set(server.live, true);
      switchTo("Alpha", "alpha");
      expect(getThemeSnapshot().theme).toBe("alpha");
      setTheme("light");
      switchTo("Beta", "beta");
      expect(getThemeSnapshot().theme).toBe("beta");
      setTheme("light");
      switchTo("Alpha", "alpha");
      expect(getThemeSnapshot().theme).toBe("light");
    } finally {
      stop();
      appAtomRegistry.set(server.policy, undefined);
      appAtomRegistry.set(server.live, true);
      vi.unstubAllGlobals();
    }
  });
});
