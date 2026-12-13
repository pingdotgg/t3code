import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

const server = vi.hoisted(() => ({
  settings: null as unknown as import("effect/reactivity").Atom.Writable<ServerSettings>,
  configs: null as unknown as import("effect/reactivity").Atom.Writable<
    ReadonlyMap<string, { readonly settings: ServerSettings }>
  >,
}));
vi.mock(import("../state/server"), async () => {
  const { Atom } = await import("effect/reactivity");
  const { DEFAULT_SERVER_SETTINGS } = await import("@t3tools/contracts");
  server.settings = Atom.make<ServerSettings>(DEFAULT_SERVER_SETTINGS);
  server.configs = Atom.make<ReadonlyMap<string, { readonly settings: ServerSettings }>>(new Map());
  const nightfall = {
    id: "nightfall",
    name: "Nightfall",
    appearance: "dark",
    canvas: "#1a1b26",
    accent: "#7aa2f7",
  } as const;
  return {
    themeServerSettingsAtom: server.settings,
    environmentServerConfigsAtom: server.configs,
    themeServerEnvironmentThemesAtom: Atom.make([nightfall]),
  } as never;
});
const persistClientSettingsUpdate = vi.hoisted(() =>
  vi.fn((update: (settings: object) => object) => Promise.resolve(update({}))),
);
vi.mock(import("./useSettings"), () => ({ persistClientSettingsUpdate }) as never);
vi.mock(import("../state/primaryEnvironment"), async () => {
  const { Atom } = await import("effect/reactivity");
  return { localEnvironmentIdAtom: Atom.make<string | null>("env-1") } as never;
});

import { appAtomRegistry } from "../rpc/atomRegistry";
import { localEnvironmentIdAtom } from "../state/primaryEnvironment";
import { THEME_APPEARANCE_MODE_STORAGE_KEY } from "../themePalette";
import {
  defaultThemeGeneration,
  defaultThemeToApply,
  startDefaultThemeAdoption,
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
  ])("$name", ({ expected, name: _name, ...defaults }) => {
    expect(adopt({ ...defaults, defaultThemeSetAt: "2026-11-13T10:00:00.000Z" })).toEqual(expected);
  });

  it("sets each newer sidebar row layout once, retrying only a failed save", async () => {
    stubWindowStorage();
    // Hosted web has no local environment; a paired server's set still applies.
    appAtomRegistry.set(localEnvironmentIdAtom as never, null);
    const adoptLayout = (defaultSidebarRowLayoutSetAt: string) => {
      const settings = { ...DEFAULT_SERVER_SETTINGS, defaultSidebarRowLayoutSetAt };
      appAtomRegistry.set(server.configs, new Map([["remote", { settings }]]));
      startDefaultThemeAdoption()();
      return Promise.allSettled(persistClientSettingsUpdate.mock.results.map(({ value }) => value));
    };
    try {
      persistClientSettingsUpdate.mockClear();
      persistClientSettingsUpdate.mockRejectedValueOnce(new Error("disk full"));
      for (let attempt = 0; attempt < 3; attempt++) await adoptLayout("2026-11-29T10:00:00.000Z");
      expect(persistClientSettingsUpdate.mock.calls[1]?.[0]({})).toEqual({ sidebarRowLayout: {} });

      // An older set from a stale cached config arrives while a newer one saves.
      const newer = Promise.withResolvers<object>();
      persistClientSettingsUpdate.mockReturnValueOnce(newer.promise);
      const adopting = [adoptLayout("2026-11-30T10:00:00.000Z")];
      adopting.push(adoptLayout("2026-11-29T12:00:00.000Z"));
      newer.resolve({});
      await Promise.all(adopting);
      expect(persistClientSettingsUpdate).toHaveBeenCalledTimes(3);
    } finally {
      appAtomRegistry.set(localEnvironmentIdAtom as never, "env-1");
      vi.unstubAllGlobals();
    }
  });
});
