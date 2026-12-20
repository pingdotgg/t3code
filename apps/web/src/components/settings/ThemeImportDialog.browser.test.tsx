import "~/index.css";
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

function themeFile(fileName: string, name: string, type: "light" | "dark", background: string) {
  return new File(
    [JSON.stringify({ name, type, colors: { "editor.background": background }, tokenColors: [] })],
    fileName,
    { type: "application/json" },
  );
}

const githubBatch = [
  themeFile("github-dark.json", "GitHub Dark", "dark", "#0d1117"),
  themeFile("github-light.json", "GitHub Light", "light", "#ffffff"),
  themeFile("github.json", "GitHub", "dark", "#111827"),
];

describe("ThemeImportDialog batch imports", () => {
  it.each([false, true])(
    "numbers a paired theme that collides within the batch (installed: %s)",
    async (alreadyInstalled) => {
      using _themes = isolateThemes();
      if (alreadyInstalled) {
        installCustomTheme(
          parseVsCodeThemeFile({ name: "GitHub", colors: { "editor.background": "#222222" } }),
        );
      }
      const onOpenChange = vi.fn();
      await using _screen = await render(
        <ThemeImportDialog
          open
          onOpenChange={onOpenChange}
          onImported={() => true}
          onImportedMany={() => {}}
        />,
      );
      await userEvent.upload(
        document.querySelector<HTMLInputElement>('input[type="file"]')!,
        githubBatch,
      );

      if (alreadyInstalled) {
        await expect.element(page.getByText("Already installed")).toBeVisible();
      } else {
        await vi.waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
      }
      expect(getCustomThemes().map((theme) => [theme.id, theme.label])).toEqual([
        ["github", "GitHub"],
        ["github-2", "GitHub 2"],
      ]);
      if (!alreadyInstalled) expect(getCustomThemes()[0]!.variants?.dark).toBeDefined();
    },
  );
});

describe("ThemeImportDialog JSON editor scroll alignment", () => {
  it("keeps the syntax overlay aligned with the textarea for trailing newlines", async () => {
    using _themes = isolateThemes();
    await using _screen = await render(
      <ThemeImportDialog
        open
        onOpenChange={() => {}}
        onImported={() => true}
        onImportedMany={() => {}}
      />,
    );
    const body = JSON.stringify(
      Object.fromEntries(Array.from({ length: 24 }, (_, index) => [`key${index}`, `#${index}`])),
      null,
      2,
    );
    const textarea = document.querySelector<HTMLTextAreaElement>("#theme-json-editor")!;
    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const cases: ReadonlyArray<readonly [string, string]> = [
      ["none", body],
      ["lf", `${body}\n`],
      ["crlf", `${body}\r\n`],
      ["cr", `${body}\r`],
      ["double-lf", `${body}\n\n`],
    ];
    for (const [label, json] of cases) {
      await userEvent.upload(
        input,
        new File([json], `${label}.json`, { type: "application/json" }),
      );
      const expectedValue = json.replace(/\r\n|\r/g, "\n");
      await expect
        .element(page.getByRole("textbox", { name: "Theme JSON" }))
        .toHaveValue(expectedValue);
      const overlay = document.querySelector<HTMLPreElement>("pre[aria-hidden]")!;
      textarea.scrollTop = textarea.scrollHeight;
      textarea.dispatchEvent(new Event("scroll"));
      expect(textarea.scrollTop, label).toBeGreaterThan(0);
      expect(overlay.scrollHeight, `${label} scrollHeight`).toBe(textarea.scrollHeight);
      expect(overlay.scrollTop, `${label} scrollTop`).toBe(textarea.scrollTop);
    }
  });
});
