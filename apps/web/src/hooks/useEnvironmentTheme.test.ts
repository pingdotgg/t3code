import { type EnvironmentTheme, ManagedPolicyTheme } from "@t3tools/contracts";
import { UNPUBLISHABLE_THEME_IDS } from "@t3tools/shared/themePalettes";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const decodeManagedPolicyTheme = Schema.decodeUnknownExit(ManagedPolicyTheme);

const publishedThemes = vi.hoisted(() => ({
  atom: null as unknown as import("effect/reactivity").Atom.Writable<ReadonlyArray<EnvironmentTheme> | null>,
  policy: null as unknown as import("effect/reactivity").Atom.Writable<
    import("@t3tools/contracts").ManagedPolicyTheme | null | undefined
  >,
}));
vi.mock(import("../state/server"), async () => {
  const { Atom } = await import("effect/reactivity");
  publishedThemes.atom = Atom.make<ReadonlyArray<EnvironmentTheme> | null>([]);
  publishedThemes.policy = Atom.make<
    import("@t3tools/contracts").ManagedPolicyTheme | null | undefined
  >(undefined);
  return {
    themeServerEnvironmentThemesAtom: publishedThemes.atom,
    globalPolicyThemeAtom: publishedThemes.policy,
  } as never;
});
const refreshTheme = vi.hoisted(() => vi.fn());
vi.mock(import("./useTheme"), () => ({ refreshTheme }) as never);

import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  getLockedPolicyThemeId,
  getThemeDefinition,
  publishedThemeDefinitions,
} from "../themePalette";
import { startEnvironmentThemeRepaint } from "./useEnvironmentTheme";

const NIGHTFALL_THEME = {
  id: "nightfall",
  name: "Nightfall",
  appearance: "dark",
  canvas: "#1a1b26",
  accent: "#7aa2f7",
} as const;

afterEach(() => {
  appAtomRegistry.set(publishedThemes.atom, []);
  appAtomRegistry.set(publishedThemes.policy, undefined);
});

describe("environment themes", () => {
  it("rejects policy themes the client could not paint", () => {
    const accepts = (value: unknown) =>
      Exit.isSuccess(decodeManagedPolicyTheme({ value, locked: true }));

    expect(accepts(NIGHTFALL_THEME)).toBe(true);
    for (const id of UNPUBLISHABLE_THEME_IDS) {
      expect(accepts({ ...NIGHTFALL_THEME, id }), id).toBe(false);
    }
    expect(accepts({ id: "plana", name: "Plana", appearance: "dark" })).toBe(false);
    expect(
      accepts({
        id: "plana",
        name: "Plana",
        appearance: "dark",
        variants: { light: { canvas: "#ffffff" } },
      }),
    ).toBe(true);
  });

  it("keeps seeds, partial palettes, and usable alternate appearances", () => {
    const theme = { name: "Shared", appearance: "dark" } as const;
    const definitions = publishedThemeDefinitions([
      NIGHTFALL_THEME,
      {
        ...theme,
        id: "partial",
        colors: { canvas: "not-a-color", text: "#ffffff", futureRole: "#ffffff" },
      },
      {
        ...theme,
        id: "light-variant",
        colors: { canvas: "not-a-color" },
        variants: { light: { canvas: "#eff1f5" } },
      },
    ]);

    expect(definitions.map((definition) => definition.id)).toEqual([
      "nightfall",
      "partial",
      "light-variant",
    ]);
  });

  // Routes without the old root sync component (/connect, prompt-link landings) never saw them.
  it("resolves published themes without a React subscriber mounted", () => {
    appAtomRegistry.set(publishedThemes.atom, [NIGHTFALL_THEME]);
    expect(getThemeDefinition("nightfall")?.label).toBe("Nightfall");

    appAtomRegistry.set(publishedThemes.atom, [{ ...NIGHTFALL_THEME, name: "Nightfall 2" }]);
    expect(getThemeDefinition("nightfall")?.label).toBe("Nightfall 2");
  });

  it("keeps a locked policy theme while no server has answered, until the policy drops it", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => store.set(key, value),
        removeItem: (key: string) => store.delete(key),
      },
    });
    const stop = startEnvironmentThemeRepaint();
    try {
      const value = { ...NIGHTFALL_THEME, id: "plana", name: "Plana" };
      appAtomRegistry.set(publishedThemes.policy, { value, locked: true });
      appAtomRegistry.set(publishedThemes.policy, undefined);
      expect(getLockedPolicyThemeId()).toBe("plana");
      expect(getThemeDefinition("plana")?.label).toBe("Plana");

      appAtomRegistry.set(publishedThemes.policy, null);
      appAtomRegistry.set(publishedThemes.policy, undefined);
      expect(getLockedPolicyThemeId()).toBeNull();
      expect(getThemeDefinition("plana")).toBeNull();
    } finally {
      stop();
      vi.unstubAllGlobals();
    }
  });

  it("resolves a locked policy theme over a published theme with the same id", () => {
    appAtomRegistry.set(publishedThemes.atom, [
      { ...NIGHTFALL_THEME, id: "plana", name: "Local Plana" },
    ]);
    appAtomRegistry.set(publishedThemes.policy, {
      value: { ...NIGHTFALL_THEME, id: "plana", name: "Plana" },
      locked: true,
    });

    expect(getThemeDefinition("plana")?.label).toBe("Plana");
  });
});
