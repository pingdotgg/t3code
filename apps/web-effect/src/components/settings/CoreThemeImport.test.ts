import { assert, it } from "@effect/vitest";

import { parseThemeBatch } from "./CoreThemeImport.ts";

const vsCodeTheme = (name: string, type: "light" | "dark") =>
  JSON.stringify({
    name,
    type,
    colors: {
      "editor.background": type === "dark" ? "#101014" : "#fdfdfd",
      "editor.foreground": type === "dark" ? "#e6e6e6" : "#1f1f1f",
    },
  });

it("imports a VS Code theme's light and dark files as one theme, as apps/web (#61939)", () => {
  const { themes, failures } = parseThemeBatch([
    { name: "github-dark.json", text: vsCodeTheme("github-dark", "dark") },
    { name: "notes.json", text: "{}" },
    { name: "github-light.json", text: vsCodeTheme("github-light", "light") },
  ]);
  assert.deepStrictEqual(
    themes.map((theme) => theme.label),
    ["Github"],
  );
  assert.strictEqual(themes[0]?.appearance, "light");
  assert.isDefined(themes[0]?.variants?.dark);
  assert.deepStrictEqual(
    failures.map((failure) => failure.name),
    ["notes.json"],
  );
});
