import { describe, expect, it } from "vite-plus/test";
import { SURFACE_STYLES } from "@t3tools/contracts/settings";
import {
  estimateMarkdownTableColumnWidths,
  formatLinearGradientCss,
  hexToOklch,
  oklchToHex,
  parseMarkdownTable,
  resolveMobileSurfaceStyleTokens,
  shiftOklch,
  splitMarkdownSurfaceBlocks,
  splitMarkdownTableBlocks,
  type MobileSurfaceStyleTokens,
  type SurfaceTokens,
} from "@t3tools/shared/mobileSurfaceStyle";
import {
  BUILT_IN_THEMES,
  T3_CHAT_THEME,
  MOBILE_THEME_IDS,
  getThemeColorsForAppearance,
} from "@t3tools/shared/themePalettes";
import {
  readDefaultMobileThemeVariables,
  readGeneratedMobileThemeVariables,
} from "./mobileTheme.test-support";
import { getMobileThemeRuntimeVariables } from "./mobileThemeVariables";

import {
  createMobileThemeVariables,
  DEFAULT_MOBILE_THEME_ID,
  flattenThemeColor,
  getMobileThemeColors,
  getMobileThemeVariables,
  resolveMobileThemeIds,
  themeColorWithAlpha,
  themeColorToNativeColor,
} from "./mobileTheme";

function relativeLuminance(hex: string): number {
  const channels = hex
    .slice(1)
    .match(/.{2}/g)!
    .map((channel) => Number.parseInt(channel, 16) / 255)
    .map((channel) => (channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrastRatio(first: string, second: string): number {
  const firstLuminance = relativeLuminance(first);
  const secondLuminance = relativeLuminance(second);
  return (
    (Math.max(firstLuminance, secondLuminance) + 0.05) /
    (Math.min(firstLuminance, secondLuminance) + 0.05)
  );
}

function allSurfaceTokens(
  tokens: MobileSurfaceStyleTokens,
): ReadonlyArray<readonly [string, SurfaceTokens]> {
  return [
    ["card", tokens.card],
    ["panel", tokens.panel],
    ["composer", tokens.composer],
    ["bubble", tokens.bubble],
    ["tableSurface", tokens.tableSurface],
    ["codeBlockSurface", tokens.codeBlockSurface],
    ["bubbleWellSurface", tokens.bubbleWellSurface],
    ["lit", tokens.lit],
    ["raised", tokens.raised],
    ["destructive", tokens.destructive],
    ["pill", tokens.pill.surface],
  ];
}

describe("mobile themes", () => {
  it("converts sRGB hex to OKLCH and shifts lightness, chroma, and hue accurately", () => {
    for (const hex of [
      "#151515",
      "#fcfcfc",
      "#346bf1",
      "#1b4ed8",
      "#e5484d",
      "#000000",
      "#ffffff",
    ]) {
      expect(oklchToHex(hexToOklch(hex))).toBe(hex);
    }
    expect(hexToOklch("#151515").l).toBeCloseTo(0.195734, 4);
    expect(shiftOklch("#151515", { dl: 0.073 })).toBe("#262626");
    expect(shiftOklch("#151515", { dl: 0.026 })).toBe("#1b1b1b");
    expect(shiftOklch("#151515", { dl: 0.048 })).toBe("#202020");
    expect(shiftOklch("#151515", { dl: -0.037 })).toBe("#0d0d0d");
    expect(shiftOklch("#fcfcfc", { dl: 0.03, lMax: 1 })).toBe("#ffffff");
    expect(shiftOklch("#fcfcfc", { dl: 0.012, lMax: 0.985 })).toBe("#fafafa");
    expect(hexToOklch(shiftOklch("#346bf1", { lMax: 0.55, cMin: 0.14 })).l).toBeLessThanOrEqual(
      0.56,
    );
  });

  it.each(MOBILE_THEME_IDS)(
    "keeps %s surfaces and actions readable across all six styles",
    (themeId) => {
      for (const appearance of ["light", "dark"] as const) {
        const dark = appearance === "dark";
        const colors = getMobileThemeRuntimeVariables(themeId, appearance, "ios");
        for (const style of SURFACE_STYLES) {
          const tokens = resolveMobileSurfaceStyleTokens(style, colors, dark);
          const label = `${themeId} ${appearance} ${style}`;

          for (const [name, surface] of allSurfaceTokens(tokens)) {
            expect(surface.topHighlightColor, `${label} ${name}`).toBeNull();
          }

          expect(tokens.codeBlockHeaderOverlay, label).toBe(
            dark ? "rgba(255, 255, 255, 0.024)" : "rgba(0, 0, 0, 0.018)",
          );
          expect(tokens.codeBlockHeaderDivider, label).toBe(
            dark ? "rgba(255, 255, 255, 0.055)" : "rgba(0, 0, 0, 0.05)",
          );
          expect(tokens.bubbleWellSurface.shadow, label).toBeNull();
          expect(tokens.bubbleWellSurface.backgroundColor, label).not.toBe(
            tokens.bubble.backgroundColor,
          );

          expect(
            contrastRatio(colors["--color-md-body"], tokens.table.fill),
            `${label} table.fill`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(colors["--color-md-strong"], tokens.table.headerFill),
            `${label} table.headerFill strong`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(colors["--color-user-bubble-foreground"], tokens.table.headerFill),
            `${label} table.headerFill user`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(colors["--color-foreground"], tokens.composer.backgroundColor),
            `${label} composer`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(tokens.litForegroundColor, tokens.lit.backgroundColor),
            `${label} lit`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(tokens.raisedForegroundColor, tokens.raised.backgroundColor),
            `${label} raised`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(tokens.destructiveForegroundColor, tokens.destructive.backgroundColor),
            `${label} destructive`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(colors["--color-md-code-text"], tokens.codeBlockSurface.backgroundColor),
            `${label} codeBlockSurface`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(
              colors["--color-user-bubble-foreground"],
              tokens.bubbleWellSurface.backgroundColor,
            ),
            `${label} bubbleWellSurface`,
          ).toBeGreaterThanOrEqual(4.5);
          if (tokens.primaryFill) {
            expect(
              contrastRatio(tokens.primaryFill, "#ffffff"),
              `${label} primaryFill`,
            ).toBeGreaterThanOrEqual(4.5);
          }
        }
      }
    },
  );

  it("matches web surface style semantics across all six styles", () => {
    for (const appearance of ["light", "dark"] as const) {
      const dark = appearance === "dark";
      const colors = getMobileThemeRuntimeVariables(DEFAULT_MOBILE_THEME_ID, appearance, "ios");
      const standard = resolveMobileSurfaceStyleTokens("gradient-rim", colors, dark);
      const flat = resolveMobileSurfaceStyleTokens("flat", colors, dark);
      const soft = resolveMobileSurfaceStyleTokens("soft-gradient", colors, dark);
      const gloss = resolveMobileSurfaceStyleTokens("aqua-gloss-full", colors, dark);
      const accentGloss = resolveMobileSurfaceStyleTokens("aqua-blue", colors, dark);
      const outline = resolveMobileSurfaceStyleTokens("gradient-rim-everywhere", colors, dark);

      // 1. Standard (gradient-rim)
      expect(standard.composer.rimColors).toBeNull();
      expect(standard.composer.borderColor).toBe(dark ? "transparent" : "rgba(0, 0, 0, 0.055)");
      expect(standard.composer.fillColors).toEqual(
        dark ? ["#202020", "#1c1c1c"] : ["#ffffff", "#fafafa"],
      );
      expect(standard.composer.shadows).toHaveLength(2);
      expect(standard.composer.shadows?.[0]).toMatchObject({
        offsetY: 1,
        radius: 2,
        opacity: dark ? 0.3 : 0.063,
      });
      expect(standard.composer.shadows?.[1]).toMatchObject({
        offsetY: 3,
        radius: 10,
        opacity: dark ? 0.22 : 0.043,
      });
      expect(standard.composer.shadow).not.toBeNull();

      expect(standard.bubble.rimColors).toBeNull();
      expect(standard.bubble.borderColor).toBe("transparent");
      expect(standard.bubble.shadow).toBeNull();

      expect(standard.card.rimColors).toBeNull();
      expect(standard.card.borderColor).toBe("transparent");
      expect(standard.card.shadow).toBeNull();

      expect(standard.panel.rimColors).toEqual(
        dark
          ? ["rgba(255, 255, 255, 0.08)", "rgba(255, 255, 255, 0.012)"]
          : ["rgba(0, 0, 0, 0.05)", "rgba(0, 0, 0, 0.008)"],
      );
      expect(standard.panel.shadow).toMatchObject({
        offsetY: 3,
        radius: 9,
        opacity: dark ? 0.35 : 0.07,
      });

      expect(standard.tableSurface.shadow).toBeNull();
      expect(standard.codeBlockSurface.shadow).toBeNull();
      expect(standard.tableSurface.rimColors).toEqual(
        dark
          ? ["rgba(0, 0, 0, 0.6)", "rgba(255, 255, 255, 0.16)"]
          : ["rgba(0, 0, 0, 0.27)", "rgba(0, 0, 0, 0.1)"],
      );
      expect(standard.codeBlockSurface.rimColors).toEqual(standard.tableSurface.rimColors);
      expect(standard.tableSurface.fillColors[0]).not.toBe(standard.tableSurface.fillColors[1]);

      expect(standard.pill.surface.fillColors[0]).toBe(standard.pill.surface.fillColors[1]);
      expect(standard.pill.surface.rimColors).toEqual(
        dark
          ? ["rgba(255, 255, 255, 0.22)", "rgba(255, 255, 255, 0.02)"]
          : ["rgba(0, 0, 0, 0.133)", "rgba(0, 0, 0, 0.012)"],
      );
      expect(standard.pill.surface.shadow).toMatchObject({
        offsetY: 1,
        radius: 3,
        opacity: dark ? 0.33 : 0.067,
      });
      expect(standard.pill.iconColor).toBe(colors["--color-icon-muted"]);
      expect(standard.pill.foregroundColor).toBe(colors["--color-foreground"]);
      expect(standard.pill.mutedForegroundColor).toBe(
        themeColorWithAlpha(colors["--color-foreground"], 0.52),
      );

      for (const button of [standard.lit, standard.raised, standard.destructive]) {
        expect(button.fillColors[0]).toBe(button.fillColors[1]);
        expect(button.rimColors).not.toBeNull();
        expect(button.shadow).toMatchObject({ offsetY: 1, radius: 2 });
      }

      expect(standard.table.columnRules).toBe(true);
      expect(standard.table.headerBold).toBe(false);
      expect(standard.table.headerFill).not.toBe(standard.table.fill);
      expect(standard.table.headerOverlay).toBe(
        dark ? "rgba(255, 255, 255, 0.028)" : "rgba(0, 0, 0, 0.02)",
      );

      // 2. Flat
      for (const [, surface] of allSurfaceTokens(flat)) {
        expect(surface.rimColors).toBeNull();
        expect(surface.shadow).toBeNull();
        expect(surface.fillColors[0]).toBe(surface.fillColors[1]);
      }
      expect(flat.shadowOpacity).toBe(0);
      expect(flat.composer.borderColor).toBe("transparent");
      expect(flat.bubble.borderColor).toBe("transparent");
      expect(flat.codeBlockSurface.borderColor).toBe("transparent");
      expect(flat.pill.surface.borderColor).toBe("transparent");
      expect(flat.lit.borderColor).toBe("transparent");
      expect(flat.raised.borderColor).toBe("transparent");
      expect(flat.destructive.borderColor).toBe("transparent");
      const flatHairline = themeColorWithAlpha(colors["--color-foreground"], 0.1);
      expect(flat.card.borderColor).toBe(flatHairline);
      expect(flat.panel.borderColor).toBe(flatHairline);
      expect(flat.tableSurface.borderColor).toBe(flatHairline);
      if (dark) {
        expect(flat.composer.backgroundColor).toBe("#262626");
        expect(flat.card.backgroundColor).toBe("#1b1b1b");
        expect(flat.pill.surface.backgroundColor).toBe("#0d0d0d");
      } else {
        expect(flat.composer.backgroundColor).not.toBe(colors["--color-thread-canvas"]);
        expect(relativeLuminance(flat.table.headerFill)).toBeGreaterThan(
          relativeLuminance(flat.table.fill),
        );
      }
      expect(flat.table.columnRules).toBe(false);
      expect(flat.table.headerBold).toBe(true);
      expect(flat.table.headerFill).not.toBe(flat.table.fill);
      expect(flat.table.headerOverlay).toBe(flat.table.headerFill);

      // 3. Soft (soft-gradient)
      for (const [, surface] of allSurfaceTokens(soft)) {
        expect(surface.rimColors).toBeNull();
        expect(surface.borderColor).toBe("transparent");
      }
      for (const shadowed of [
        soft.card,
        soft.panel,
        soft.composer,
        soft.pill.surface,
        soft.lit,
        soft.raised,
        soft.destructive,
      ]) {
        expect(shadowed.shadow).toMatchObject({
          offsetY: 1,
          radius: 2,
          opacity: dark ? 0.35 : 0.071,
        });
        expect(shadowed.fillColors[0]).not.toBe(shadowed.fillColors[1]);
      }
      expect(soft.bubble.shadow).toBeNull();
      expect(soft.tableSurface.shadow).toBeNull();
      expect(soft.codeBlockSurface.shadow).toBeNull();
      expect(soft.shadowOpacity).toBe(dark ? 0.35 : 0.071);
      expect(soft.table.headerOverlay).toBe("transparent");
      expect(soft.table.columnRules).toBe(true);
      expect(soft.table.headerBold).toBe(false);

      // 4. Gloss (aqua-gloss-full)
      for (const control of [gloss.pill.surface, gloss.lit, gloss.raised, gloss.destructive]) {
        expect(control.fillColors).toHaveLength(4);
        expect(control.fillLocations).toEqual([0, 0.5, 0.5, 1]);
        expect(control.rimColors).toBeNull();
        expect(control.borderColor).toBe("transparent");
        expect(control.shadow).not.toBeNull();
      }
      expect(gloss.pill.surface.shadow).toMatchObject({
        offsetY: 1,
        radius: 3,
        opacity: dark ? 0.55 : 0.12,
      });
      for (const container of [gloss.card, gloss.panel]) {
        expect(container.fillColors).toHaveLength(2);
        expect(container.rimColors).toBeNull();
        expect(container.borderColor).toBe("transparent");
        expect(container.shadow).toMatchObject({
          offsetY: 1,
          radius: 2,
          opacity: dark ? 0.4 : 0.082,
        });
      }
      expect(gloss.bubble.fillColors).toHaveLength(2);
      expect(gloss.bubble.rimColors).toBeNull();
      expect(gloss.bubble.borderColor).toBe("transparent");
      expect(gloss.bubble.shadow).toBeNull();
      expect(gloss.tableSurface.fillColors).toHaveLength(2);
      expect(gloss.tableSurface.shadow).toBeNull();
      expect(gloss.tableSurface.rimColors).toEqual(
        dark
          ? ["rgba(255, 255, 255, 0.09)", "rgba(255, 255, 255, 0.04)"]
          : ["rgba(0, 0, 0, 0.09)", "rgba(0, 0, 0, 0.06)"],
      );
      expect(gloss.codeBlockSurface.shadow).toBeNull();
      expect(gloss.codeBlockSurface.rimColors).toEqual(gloss.tableSurface.rimColors);
      expect(gloss.composer.fillColors).toEqual(standard.composer.fillColors);
      expect(gloss.composer.rimColors).toBeNull();
      expect(gloss.composer.borderColor).toBe(dark ? "transparent" : "rgba(0, 0, 0, 0.055)");
      expect(gloss.composer.shadow).toMatchObject({
        offsetY: 1,
        radius: 2,
        opacity: dark ? 0.4 : 0.082,
      });
      expect(gloss.primaryFill).toBeUndefined();
      expect(gloss.selectionFill).toBeUndefined();

      // 5. Accent gloss (aqua-blue)
      expect(accentGloss.card).toEqual(gloss.card);
      expect(accentGloss.panel).toEqual(gloss.panel);
      expect(accentGloss.composer).toEqual(gloss.composer);
      expect(accentGloss.bubble).toEqual(gloss.bubble);
      expect(accentGloss.tableSurface).toEqual(gloss.tableSurface);
      expect(accentGloss.codeBlockSurface).toEqual(gloss.codeBlockSurface);
      expect(accentGloss.raised).toEqual(gloss.raised);
      expect(accentGloss.destructive).toEqual(gloss.destructive);
      expect(accentGloss.table).toEqual(gloss.table);
      expect(accentGloss.lit.fillColors).toHaveLength(4);
      expect(accentGloss.lit.fillLocations).toEqual([0, 0.5, 0.5, 1]);
      expect(accentGloss.lit.rimColors).toBeNull();
      expect(accentGloss.lit.borderColor).toBe("transparent");
      expect(accentGloss.litForegroundColor).toBe("#ffffff");
      expect(accentGloss.pill.surface.fillColors).toHaveLength(4);
      expect(accentGloss.pill.surface.fillLocations).toEqual([0, 0.5, 0.5, 1]);
      expect(accentGloss.pill.surface.rimColors).toBeNull();
      expect(accentGloss.pill.surface.borderColor).toBe("transparent");
      expect(accentGloss.pill.foregroundColor).toBe("#ffffff");
      expect(accentGloss.pill.iconColor).toBe("#ffffff");
      expect(accentGloss.pill.mutedForegroundColor).toBe("rgba(255, 255, 255, 0.64)");
      expect(accentGloss.pill.stopColor).toBe("#ff6b6b");
      expect(accentGloss.primaryFill).toBeDefined();
      expect(accentGloss.selectionFill).toBeDefined();

      // 6. Outline (gradient-rim-everywhere)
      for (const [, surface] of allSurfaceTokens(outline)) {
        expect(surface.shadow).toBeNull();
        expect(surface.fillColors[0]).toBe(surface.fillColors[1]);
      }
      expect(outline.shadowOpacity).toBe(0);
      for (const rimmed of [
        outline.card,
        outline.panel,
        outline.composer,
        outline.tableSurface,
        outline.codeBlockSurface,
        outline.pill.surface,
        outline.raised,
        outline.lit,
        outline.destructive,
      ]) {
        expect(rimmed.rimColors).not.toBeNull();
      }
      expect(outline.card.borderTopColor).not.toBe(outline.card.borderColor);
      expect(outline.bubble.rimColors).toBeNull();
      expect(outline.bubble.borderColor).toBe("transparent");
      expect(outline.bubble.shadow).toBeNull();
      expect(outline.bubble.backgroundColor).toBe(outline.raised.backgroundColor);
    }
  });

  it("formats linear gradient CSS and splits top-level markdown tables safely", () => {
    expect(formatLinearGradientCss(["#111111"])).toBeUndefined();
    expect(formatLinearGradientCss(["#111111", "#222222"])).toBe(
      "linear-gradient(180deg, #111111, #222222)",
    );
    expect(formatLinearGradientCss(["#111111", "#222222"], [0, 0.5])).toBe(
      "linear-gradient(180deg, #111111 0%, #222222 50%)",
    );

    expect(splitMarkdownTableBlocks("Plain paragraph without tables")).toEqual([
      { kind: "markdown", text: "Plain paragraph without tables", line: 0 },
    ]);

    const withCodeFence = [
      "Intro",
      "",
      "```md",
      "| Not | A Table |",
      "| --- | --- |",
      "| 1 | 2 |",
      "```",
      "",
      "| Col A | Col B |",
      "| --- | ---: |",
      "| [Ref][r] | 42 |",
      "",
      "Outro",
      "",
      "[r]: https://example.com",
    ].join("\n");

    const segments = splitMarkdownTableBlocks(withCodeFence);
    expect(segments.map((segment) => segment.kind)).toEqual(["markdown", "table", "markdown"]);
    expect(segments[0]!.text).toContain("```md");
    expect(segments[1]!.text).toContain("| Col A | Col B |");
    expect(segments[1]!.text).toContain("[r]: https://example.com");
    expect(segments[2]!.text).toContain("Outro");
  });

  it("parses GFM tables with alignments, escapes, code spans, line breaks, ragged rows, and ref defs", () => {
    const tableMarkdown = [
      "[top]: https://top.example.com",
      "",
      "| Name | Pattern | Align | Notes |",
      "| :--- | :---: | ---: | --- |",
      "| `a | b` | a \\| b | 42 | line 1<br>line 2<br/>line 3<br />line 4&#10;`<br>` |",
      "| Short | Only two |",
      "| Extra | Two | Three | Four | Dropped |",
      "| ``x | y`` | [Ref][r] | 99 | trailing \\| |",
      "",
      "[r]: https://example.com",
    ].join("\n");

    const parsed = parseMarkdownTable(tableMarkdown);
    expect(parsed).toEqual({
      headers: ["Name", "Pattern", "Align", "Notes"],
      alignments: ["left", "center", "right", null],
      rows: [
        ["`a | b`", "a | b", "42", "line 1\nline 2\nline 3\nline 4\n`<br>`"],
        ["Short", "Only two", "", ""],
        ["Extra", "Two", "Three", "Four"],
        ["``x | y``", "[Ref][r]", "99", "trailing |"],
      ],
      refDefs: "[top]: https://top.example.com\n[r]: https://example.com",
    });

    expect(parseMarkdownTable("Not a table")).toBeNull();
    expect(parseMarkdownTable("| A | B |\n| --- |\n| 1 | 2 |")).toBeNull();
    expect(parseMarkdownTable("```md\n| A | B |\n| --- | --- |\n```")).toBeNull();
  });

  it("estimates deterministic column widths by stripping inline markdown syntax and clamping", () => {
    const parsed = parseMarkdownTable(
      [
        "| ID | Link | Description | Multi |",
        "| --- | --- | --- | --- |",
        "| **1** | [Docs](https://example.com/very/long/url/that/should/not/widen/this/column) | This is an intentionally very long prose description that should clamp cleanly at maxWidth | short<br>medium line |",
        "| `2` | *API* | `inline_code_symbol` | ok |",
      ].join("\n"),
    )!;

    const widths = estimateMarkdownTableColumnWidths(parsed);
    expect(widths).toHaveLength(4);
    expect(widths[0]).toBe(64);
    expect(widths[1]).toBe(64);
    expect(widths[2]).toBe(280);
    expect(widths[3]!).toBeGreaterThan(64);
    expect(widths[3]!).toBeLessThan(280);
    expect(estimateMarkdownTableColumnWidths(parsed)).toEqual(widths);

    const custom = estimateMarkdownTableColumnWidths(parsed, {
      fontSize: 16,
      cellPaddingHorizontal: 16,
      minWidth: 80,
      maxWidth: 200,
    });
    expect(custom[0]).toBe(80);
    expect(custom[2]).toBe(200);
  });

  it("splits top-level tables and fenced code blocks while preserving nested list fences and streaming code", () => {
    expect(splitMarkdownSurfaceBlocks("Plain paragraph without surfaces")).toEqual([
      { kind: "markdown", text: "Plain paragraph without surfaces", line: 0 },
    ]);

    const doc = [
      "Intro with ```inline``` code",
      "",
      "```ts",
      "const arr = [1, 2];",
      "| Not | A Table |",
      "| --- | --- |",
      "```",
      "",
      "| Col A | Col B |",
      "| --- | ---: |",
      "| [Ref][r] | 42 |",
      "~~~bash",
      "echo ok",
      "~~~",
      "",
      "- List item",
      "  ```js",
      "  nestedInList();",
      "  ```",
      "",
      "[r]: https://example.com",
      "",
      "```py",
      "def streaming_unclosed():",
      "    return [1]",
    ].join("\n");

    const segments = splitMarkdownSurfaceBlocks(doc);
    expect(segments.map((segment) => ({ kind: segment.kind, line: segment.line }))).toEqual([
      { kind: "markdown", line: 0 },
      { kind: "code", line: 2 },
      { kind: "table", line: 8 },
      { kind: "code", line: 11 },
      { kind: "markdown", line: 14 },
      { kind: "code", line: 22 },
    ]);

    expect(segments[0]!.text).toContain("```inline```");
    expect(segments[1]!.text).toContain("const arr = [1, 2];");
    expect(segments[1]!.text).not.toContain("[r]: https://example.com");
    expect(segments[2]!.text).toContain("| Col A | Col B |");
    expect(segments[2]!.text).toContain("[r]: https://example.com");
    expect(segments[3]!.text).toContain("echo ok");
    expect(segments[4]!.text).toContain("nestedInList();");
    expect(segments[5]!.text).toContain("def streaming_unclosed():");
    expect(segments[5]!.text).not.toContain("[r]: https://example.com");
  });

  it("declares every runtime theme variable in the static stylesheet", () => {
    const generatedVariables = createMobileThemeVariables(T3_CHAT_THEME.colors, "light");
    expect(Object.keys(readDefaultMobileThemeVariables("light")).sort()).toEqual(
      Object.keys(generatedVariables).sort(),
    );
    expect(Object.keys(readDefaultMobileThemeVariables("dark")).sort()).toEqual(
      Object.keys(generatedVariables).sort(),
    );
  });

  it.each(MOBILE_THEME_IDS)("uses the web color roles for %s in both appearances", (themeId) => {
    for (const appearance of ["light", "dark"] as const) {
      const theme = BUILT_IN_THEMES.find((candidate) => candidate.id === themeId);
      const colors =
        theme && themeId !== "t3-code-classic"
          ? getThemeColorsForAppearance(theme, appearance)!
          : getMobileThemeColors(themeId, appearance);
      const variables =
        themeId === DEFAULT_MOBILE_THEME_ID
          ? readDefaultMobileThemeVariables(appearance)
          : getMobileThemeVariables(themeId, appearance);
      expect(variables["--color-screen"]).toBe(themeColorToNativeColor(colors.canvas));
      expect(variables["--color-thread-canvas"]).toBe(variables["--color-screen"]);
      expect(variables["--color-drawer"]).toBe(themeColorToNativeColor(colors.sidebar));
      expect(variables["--color-thread-hover"]).toBe(
        themeColorToNativeColor(colors.sidebarRowHover),
      );
      expect(variables["--color-card"]).toBe(themeColorToNativeColor(colors.surface));
      expect(variables["--color-composer-surface"]).toBe(
        themeColorWithAlpha(variables["--color-grouped-card"], appearance === "dark" ? 0.9 : 0.94),
      );
      expect(variables["--color-thread-selected"]).toBe(
        themeColorToNativeColor(colors.sidebarRowActive),
      );
      expect(variables["--color-thread-selected-foreground"]).toBe(
        themeColorToNativeColor(colors.sidebarForeground),
      );
      expect(variables["--color-primary"]).toBe(themeColorToNativeColor(colors.messageAction));
      if (themeId === DEFAULT_MOBILE_THEME_ID) {
        expect(variables["--color-prominent-action"]).toBe(variables["--color-primary"]);
        expect(variables["--color-prominent-action-foreground"]).toBe(
          variables["--color-primary-foreground"],
        );
      }
      if (themeId !== DEFAULT_MOBILE_THEME_ID) {
        expect(variables["--color-user-bubble"]).toBe(
          themeColorToNativeColor(colors.messageSurface),
        );
      }
      expect(
        contrastRatio(variables["--color-foreground"], variables["--color-screen"]),
      ).toBeGreaterThanOrEqual(4.5);
      for (const [foreground, surface] of [
        ["--color-drawer-foreground", "--color-drawer"],
        ["--color-drawer-foreground-muted", "--color-drawer"],
        ["--color-drawer-foreground", "--color-thread-hover"],
        ["--color-drawer-foreground-muted", "--color-thread-hover"],
        ["--color-thread-selected-foreground-muted", "--color-thread-selected"],
        ["--color-primary-foreground", "--color-primary"],
        ["--color-primary-text", "--color-screen"],
        ["--color-primary-text", "--color-card"],
        ["--color-primary-text", "--color-card-alt"],
        ["--color-primary-text", "--color-sheet-solid"],
        ["--color-foreground", "--color-sheet-solid"],
        ["--color-foreground-muted", "--color-sheet-solid"],
        ["--color-foreground-secondary", "--color-screen"],
        ["--color-foreground-tertiary", "--color-screen"],
        ["--color-primary-text", "--color-grouped-card"],
        ["--color-foreground", "--color-grouped-card"],
        ["--color-foreground-muted", "--color-grouped-card"],
        ["--color-placeholder", "--color-grouped-card"],
        ["--color-secondary-foreground", "--color-secondary"],
        ["--color-user-bubble-foreground", "--color-user-bubble"],
        ["--color-warning-foreground", "--color-warning"],
        ["--color-danger-foreground", "--color-danger"],
        ["--color-md-body", "--color-screen"],
        ["--color-md-strong", "--color-screen"],
        ["--color-md-link", "--color-screen"],
        ["--color-md-code-text", "--color-md-code-bg"],
      ] as const) {
        expect(
          contrastRatio(variables[foreground], variables[surface]),
          `${appearance}: ${foreground} on ${surface}`,
        ).toBeGreaterThanOrEqual(4.5);
      }
      expect(
        contrastRatio(
          variables["--color-thread-selected-foreground"],
          variables["--color-thread-selected"],
        ),
      ).toBeGreaterThanOrEqual(4.5);
    }
  });

  it.each(MOBILE_THEME_IDS)("separates %s filled groups from their sheets", (themeId) => {
    for (const appearance of ["light", "dark"] as const) {
      const generated = readGeneratedMobileThemeVariables(
        themeId === DEFAULT_MOBILE_THEME_ID ? appearance : `${themeId}-${appearance}`,
      );
      expect(generated).toEqual(getMobileThemeVariables(themeId, appearance));
      for (const platform of ["ios", "android"]) {
        const variables = getMobileThemeRuntimeVariables(themeId, appearance, platform);
        const sheet = variables["--color-sheet-solid"];
        const group = variables["--color-grouped-card"];
        if (appearance === "dark") {
          expect(
            relativeLuminance(flattenThemeColor(variables["--color-header"], sheet)),
            `${platform}: chrome below the sheet`,
          ).toBeLessThan(relativeLuminance(sheet));
        }
        expect(
          contrastRatio(group, sheet),
          `${platform} ${appearance}: grouped surface on sheet`,
        ).toBeGreaterThanOrEqual(1.025);
        for (const role of [
          "--color-foreground",
          "--color-foreground-secondary",
          "--color-foreground-muted",
          "--color-placeholder",
          "--color-primary-text",
        ] as const) {
          expect(
            contrastRatio(variables[role], group),
            `${platform} ${appearance}: ${role} on grouped surface`,
          ).toBeGreaterThanOrEqual(4.5);
        }
        if (platform === "android") {
          const header = flattenThemeColor(variables["--color-header"], sheet);
          for (const role of ["--color-header-foreground", "--color-foreground-muted"] as const) {
            expect(
              contrastRatio(variables[role], header),
              `${appearance}: ${role} on Android header`,
            ).toBeGreaterThanOrEqual(4.5);
          }
          if (appearance === "dark") {
            for (const surface of [variables["--color-screen"], header]) {
              expect(
                contrastRatio(group, surface),
                `dark grouped surface on Android ${surface}`,
              ).toBeGreaterThanOrEqual(1.025);
            }
          }
        }
        const selected = variables["--color-thread-selected"];
        expect(
          contrastRatio(selected, flattenThemeColor(variables["--color-drawer"], sheet)),
          `${platform} ${appearance}: selected row on drawer`,
        ).toBeGreaterThanOrEqual(1.2);
        for (const role of [
          "--color-thread-selected-foreground",
          "--color-thread-selected-foreground-muted",
        ] as const) {
          expect(
            contrastRatio(variables[role], selected),
            `${platform} ${appearance}: ${role} on selected row`,
          ).toBeGreaterThanOrEqual(4.5);
        }
        expect(
          contrastRatio(variables["--color-foreground-muted"], variables["--color-secondary"]),
          `${platform} ${appearance}: muted label on secondary surface`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("migrates one theme choice to both appearances and preserves independent choices", () => {
    expect(resolveMobileThemeIds({ themeId: "grove" })).toEqual({
      light: "grove",
      dark: "grove",
    });
    expect(
      resolveMobileThemeIds({ themeId: "grove", lightThemeId: "iris", darkThemeId: "ocean" }),
    ).toEqual({ light: "iris", dark: "ocean" });
    expect(resolveMobileThemeIds({ themeId: "grove", lightThemeId: "missing" })).toEqual({
      light: DEFAULT_MOBILE_THEME_ID,
      dark: "grove",
    });
  });
});
