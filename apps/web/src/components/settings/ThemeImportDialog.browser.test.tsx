import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { __resetClientSettingsPersistenceForTests } from "../../hooks/useSettings";
import {
  CUSTOM_THEMES_STORAGE_KEY,
  getCustomThemes,
  installCustomTheme,
  invalidateCustomThemes,
  themeColorToHex,
} from "../../themePalette";
import { parseVsCodeThemeFile } from "@t3tools/shared/vscodeThemeImport";
import { ThemeImportDialog } from "./ThemeImportDialog";

const searchOpenVsxThemes = vi.hoisted(() => vi.fn());

vi.mock("../chat/GlobalVoiceInputIndicator", () => ({ GlobalVoiceInputIndicator: () => null }));
vi.mock("../../hooks/useEnvironmentTheme", () => ({ useEnvironmentThemeDefinitions: () => [] }));
vi.mock("@t3tools/shared/openVsxThemes", () => ({
  searchOpenVsxThemes,
  importOpenVsxThemeExtension: vi.fn(),
}));

function isolateThemes() {
  const previous = localStorage.getItem(CUSTOM_THEMES_STORAGE_KEY);
  localStorage.removeItem(CUSTOM_THEMES_STORAGE_KEY);
  invalidateCustomThemes();
  return {
    [Symbol.dispose]() {
      if (previous === null) localStorage.removeItem(CUSTOM_THEMES_STORAGE_KEY);
      else localStorage.setItem(CUSTOM_THEMES_STORAGE_KEY, previous);
      invalidateCustomThemes();
    },
  };
}

function themeJsonc(name: string, background: string) {
  return `{
    // Tuned for 16" MacBook display
    "$schema": "https://example.com/color-theme.json",
    /* "night" variant */
    "name": "${name}",
    "colors": {
      "editor.background": "${background}",
    },
    "tokenColors": [],
  }`;
}

describe("ThemeImportDialog JSONC imports", () => {
  it.each(["paste", "file"])("imports a VS Code JSONC theme from %s", async (source) => {
    using _themes = isolateThemes();
    await using _screen = await render(
      <ThemeImportDialog
        open
        onOpenChange={() => {}}
        onImported={() => true}
        onImportedMany={() => {}}
      />,
    );
    const json = themeJsonc("JSONC Night", "#002b36");
    if (source === "paste") {
      await page.getByRole("textbox", { name: "Theme JSON" }).fill(json);
    } else {
      const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
      await userEvent.upload(input, new File([json], "night.json", { type: "application/json" }));
      await expect.element(page.getByRole("textbox", { name: "Theme JSON" })).toHaveValue(json);
    }
    expect(
      Array.from(document.querySelectorAll("pre code span"), (token) => token.textContent),
    ).toEqual([
      '"$schema"',
      '"https://example.com/color-theme.json"',
      '"name"',
      '"JSONC Night"',
      '"colors"',
      '"editor.background"',
      '"#002b36"',
      '"tokenColors"',
    ]);
    await page.getByRole("button", { name: "Add theme", exact: true }).click();

    expect(getCustomThemes().map((theme) => theme.label)).toEqual(["JSONC Night"]);
    expect(themeColorToHex(getCustomThemes()[0]!.colors.canvas)).toBe("#002b36");
  });
});

type ThemeSpec = [file: string, name: string, bg: string, type: "light" | "dark", comment?: string];
function themeFile([file, name, bg, type, comment]: ThemeSpec) {
  const tokenColors = comment ? [{ scope: "comment", settings: { foreground: comment } }] : [];
  return new File(
    [JSON.stringify({ name, type, colors: { "editor.background": bg }, tokenColors })],
    file,
    { type: "application/json" },
  );
}

describe("ThemeImportDialog batch post-pair deduplication", () => {
  it("deduplicates paired themes within a batch while preserving conflicts with installed themes", async () => {
    using _themes = isolateThemes();
    const runBatch = async (
      specs: ThemeSpec[],
      options?: { existing?: Parameters<typeof parseVsCodeThemeFile>[0]; conflictLabel?: string },
    ) => {
      localStorage.removeItem(CUSTOM_THEMES_STORAGE_KEY);
      invalidateCustomThemes();
      if (options?.existing) installCustomTheme(parseVsCodeThemeFile(options.existing));
      const onOpenChange = vi.fn();
      const onImportedMany = vi.fn();
      await using _screen = await render(
        <ThemeImportDialog
          open
          onOpenChange={onOpenChange}
          onImported={() => true}
          onImportedMany={onImportedMany}
        />,
      );
      await userEvent.upload(
        document.querySelector<HTMLInputElement>('input[type="file"]')!,
        specs.map(themeFile),
      );
      if (options?.conflictLabel) {
        await expect.element(page.getByText("Already installed")).toBeVisible();
        expect(page.getByText(options.conflictLabel, { exact: true }).query()).not.toBeNull();
        expect(onOpenChange).not.toHaveBeenCalledWith(false);
      } else {
        await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
        expect(page.getByText("Already installed").query()).toBeNull();
      }
      return { themes: getCustomThemes(), onImportedMany };
    };
    const ids = (themes: ReturnType<typeof getCustomThemes>) => themes.map((t) => [t.id, t.label]);
    const githubPair: ThemeSpec[] = [
      ["github-dark.json", "GitHub Dark", "#0d1117", "dark"],
      ["github-light.json", "GitHub Light", "#ffffff", "light"],
      ["github.json", "GitHub", "#111827", "dark"],
    ];

    const first = await runBatch(githubPair);
    expect(ids(first.themes)).toEqual([
      ["github", "GitHub"],
      ["github-2", "GitHub 2"],
    ]);
    expect(first.themes[0]!.appearance).toBe("light");
    expect(first.themes[0]!.variants?.dark).toBeDefined();
    expect(themeColorToHex(first.themes[1]!.colors.canvas)).toBe("#111827");
    expect(first.onImportedMany).toHaveBeenCalledTimes(1);

    const ocean = await runBatch([
      ["ocean.json", "Ocean", "#0f172a", "dark"],
      ["ocean-dark.json", "Ocean Dark", "#001f2f", "dark", "#64748b"],
      ["ocean-light.json", "Ocean Light", "#f0f9ff", "light", "#475569"],
    ]);
    expect(ids(ocean.themes)).toEqual([
      ["ocean-vscode", "Ocean"],
      ["ocean-2", "Ocean 2"],
    ]);
    expect(ocean.themes[1]!.appearance).toBe("light");
    expect(ocean.themes[1]!.variants?.dark).toBeDefined();
    expect(ocean.themes[1]!.syntax?.light?.comment?.color).toBe("#475569");
    expect(ocean.themes[1]!.syntax?.dark?.comment?.color).toBe("#64748b");

    const duped = await runBatch([
      ["github-dark.json", "GitHub Dark", "#0d1117", "dark"],
      ["github-light.json", "GitHub Light", "#ffffff", "light"],
      ["github-dark.json", "GitHub Dark", "#161b22", "dark"],
      ["github-light.json", "GitHub Light", "#f6f8fa", "light"],
      ["github.json", "GitHub", "#111827", "dark"],
    ]);
    expect(ids(duped.themes)).toEqual([
      ["github", "GitHub"],
      ["github-2", "GitHub 2"],
      ["github-3", "GitHub 3"],
    ]);

    const conflict = await runBatch(githubPair, {
      existing: { name: "GitHub", type: "dark", colors: { "editor.background": "#222222" } },
      conflictLabel: "GitHub",
    });
    expect(ids(conflict.themes)).toEqual([
      ["github", "GitHub"],
      ["github-2", "GitHub 2"],
    ]);
  });
});
