import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t2code/contracts/settings";
import { describe, expect, it, vi } from "vite-plus/test";

const server = vi.hoisted(() => ({
  settings: null as unknown as import("effect/reactivity").Atom.Writable<ServerSettings>,
  configs: null as unknown as import("effect/reactivity").Atom.Writable<
    ReadonlyMap<string, { readonly settings: ServerSettings }>
  >,
}));
vi.mock(import("../state/server"), async () => {
  const { Atom } = await import("effect/reactivity");
  const { DEFAULT_SERVER_SETTINGS } = await import("@t2code/contracts/settings");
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
// Client settings as a queue of updates, like the real store: each runs on the settings saved so far.
const client = vi.hoisted(() => ({
  settings: { sidebarRowLayout: {} as object, sidebarRowLayoutSetAt: "" },
  queue: Promise.resolve(),
  fail: false,
}));
vi.mock(
  import("./useSettings"),
  () =>
    ({
      getClientSettings: () => client.settings,
      persistClientSettingsUpdate: (update: (settings: typeof client.settings) => object) => {
        const saved = client.queue.then(() => {
          if (client.fail) throw ((client.fail = false), new Error("disk full"));
          client.settings = update(client.settings) as typeof client.settings;
        });
        client.queue = saved.catch(() => undefined);
        return saved;
      },
    }) as never,
);
vi.mock(import("../state/primaryEnvironment"), async () => {
  const { Atom } = await import("effect/reactivity");
  return { localEnvironmentIdAtom: Atom.make<string | null>("env-1") } as never;
});

import { appAtomRegistry } from "../rpc/atomRegistry";
import { localEnvironmentIdAtom } from "../state/primaryEnvironment";
import { THEME_APPEARANCE_MODE_STORAGE_KEY } from "../themePalette";
import { defaultThemeGeneration, defaultThemeToApply, startDefaultThemeAdoption, themeSetsOwnMode } from "./useDefaultTheme";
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

  // `t2code theme set` of a theme this client already wears must still act, which
  // is why the generation carries the set time and not just the value.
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

  it("applies each newer agent layout once, and never over a later local edit", async () => {
    // Hosted web has no local environment; a paired server's set still applies.
    appAtomRegistry.set(localEnvironmentIdAtom as never, null);
    const stop = startDefaultThemeAdoption();
    const serverSets = (...sets: Array<[string, object]>) => {
      appAtomRegistry.set(
        server.configs,
        new Map(
          sets.map(([setAt, layout], index) => [
            `server-${index}`,
            {
              settings: {
                ...DEFAULT_SERVER_SETTINGS,
                defaultSidebarRowLayout: layout as never,
                defaultSidebarRowLayoutSetAt: setAt,
              },
            },
          ]),
        ),
      );
      return client.queue;
    };
    const agentLayout = { top: ["branch"] };
    try {
      client.fail = true;
      await serverSets(["2026-11-29T10:00:00.000Z", agentLayout]);
      expect(client.settings.sidebarRowLayoutSetAt).toBe("");
      // A failed save is retried on the next config push.
      await serverSets(["2026-11-29T10:00:00.000Z", agentLayout]);
      expect(client.settings).toEqual({
        sidebarRowLayout: agentLayout,
        sidebarRowLayoutSetAt: "2026-11-29T10:00:00.000Z",
      });

      // An edit saved while a newer set waits in the queue still wins.
      const queued = serverSets(["2026-11-29T10:01:00.000Z", {}]);
      const edited = {
        sidebarRowLayout: { middle: ["title:wrap"] },
        sidebarRowLayoutSetAt: "2026-11-29T10:02:00.000Z",
      };
      client.settings = edited;
      await queued;
      expect(client.settings).toEqual(edited);

      // A server that reconnects later with an older reset does not undo the edit.
      await serverSets(["2026-11-29T10:00:00.000Z", agentLayout], ["2026-11-29T10:01:00.000Z", {}]);
      expect(client.settings).toEqual(edited);
    } finally {
      stop();
      appAtomRegistry.set(localEnvironmentIdAtom as never, "env-1");
    }
  });
});
