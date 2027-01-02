import { getCustomMobileThemeVariables, readSavedMobileThemes } from "@t3tools/shared/mobileTheme";
import { describe, expect, it } from "vite-plus/test";

import {
  copyOfInstalledTheme,
  readMobileThemeImport,
  setThemeDraftAdvanced,
  setThemeDraftColor,
  themeDraft,
  themeDraftProblem,
  themeDraftSections,
  themeFromDraft,
} from "./themeEditor.ts";

const file = JSON.stringify({
  version: 1,
  name: "Rosewood",
  appearance: "dark",
  colors: { canvas: "#20100f", accent: "tomato" },
});

describe("mobile themes", () => {
  it("reads a theme file, survives a restart, and offers a copy when it is installed", () => {
    const { theme, replaces } = readMobileThemeImport(file, []);
    expect(replaces).toBe(false);
    expect(readSavedMobileThemes(JSON.parse(JSON.stringify([theme])))).toEqual([theme]);
    expect(getCustomMobileThemeVariables(theme.colors, "dark")["--color-screen"]).toBe("#20100f");

    const again = readMobileThemeImport(file, [theme]);
    expect(again).toEqual({ theme, replaces: true });
    expect(copyOfInstalledTheme(again.theme, [theme])).toMatchObject({
      id: "rosewood-1",
      label: "Rosewood (1)",
    });
    const renamed = { ...theme, id: "other", label: "Rosewood (1)" };
    expect(copyOfInstalledTheme(theme, [theme, renamed]).label).toBe("Rosewood (2)");
  });

  it("drops saved entries it cannot read instead of the whole list", () => {
    const { theme } = readMobileThemeImport(file, []);
    expect(readSavedMobileThemes([null, { id: "dark", label: "Dark" }, theme, theme])).toEqual([
      theme,
    ]);
  });

  it("keeps an unfinished color out of the theme and stops the save", () => {
    let draft = { ...themeDraft(null), name: "Mine" };
    draft = setThemeDraftColor(draft, "dark", "accent", "#ff0000");
    draft = setThemeDraftColor(draft, "dark", "canvas", "#12");
    expect(themeDraftProblem(draft, [])?.appearance).toBe("dark");
    draft = setThemeDraftColor(draft, "dark", "canvas", "#101010");
    expect(themeDraftProblem(draft, [])).toBeNull();
    expect(themeFromDraft(draft)).toMatchObject({ id: "mine", managed: true });
    expect(themeDraftProblem(draft, [themeFromDraft(draft)])).not.toBeNull();
  });

  it("keeps both palettes when inspecting advanced colors without changing them", () => {
    const draft = { ...themeDraft(null), name: "Mine" };
    const saved = themeFromDraft(setThemeDraftColor(draft, "light", "accent", "#2563eb"));
    const [installed] = readSavedMobileThemes(JSON.parse(JSON.stringify([saved])));
    for (const initial of [draft, themeDraft(installed!)]) {
      const advanced = setThemeDraftAdvanced(initial, true);
      const back = setThemeDraftAdvanced(advanced, false);
      expect(themeFromDraft(back)).toEqual(themeFromDraft(initial));
      const edited = setThemeDraftColor(advanced, "dark", "canvas", "#262626");
      const guided = setThemeDraftAdvanced(edited, false);
      expect(guided.colors.dark).not.toEqual(edited.colors.dark);
      expect(guided.colors.dark).not.toEqual(initial.colors.dark);
    }
  });

  it("opens an imported theme with every color, so saving keeps them", () => {
    const { theme } = readMobileThemeImport(file, []);
    const draft = themeDraft(theme);
    expect(draft.advanced).toBe(true);
    expect(themeDraftSections(draft, "dark").length).toBeGreaterThan(1);
    expect(themeFromDraft(draft)).toEqual(theme);
    expect(themeFromDraft(setThemeDraftAdvanced(draft, false)).colors).not.toEqual(theme.colors);
  });
});
