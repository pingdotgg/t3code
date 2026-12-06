import { describe, expect, it } from "vite-plus/test";
import { SURFACE_STYLES } from "@t3tools/contracts/settings";
import {
  formatLinearGradientCss,
  resolveMobileSurfaceStyleTokens,
  splitMarkdownTableBlocks,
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

describe("mobile themes", () => {
  it.each(MOBILE_THEME_IDS)("keeps %s table text and accent actions readable", (themeId) => {
    for (const appearance of ["light", "dark"] as const) {
      const colors = getMobileThemeRuntimeVariables(themeId, appearance, "ios");
      for (const style of SURFACE_STYLES) {
        const { primaryFill, table } = resolveMobileSurfaceStyleTokens(
          style,
          colors,
          appearance === "dark",
        );
        const label = `${appearance} ${style}`;
        expect(contrastRatio(colors["--color-md-body"], table.fill), label).toBeGreaterThanOrEqual(
          4.5,
        );
        expect(
          contrastRatio(colors["--color-md-strong"], table.headerFill),
          label,
        ).toBeGreaterThanOrEqual(4.5);
        expect(
          contrastRatio(colors["--color-user-bubble-foreground"], table.headerFill),
          label,
        ).toBeGreaterThanOrEqual(4.5);
        if (primaryFill) {
          expect(contrastRatio(primaryFill, "#ffffff"), label).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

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

      expect(standard.table.columnRules).toBe(true);
      expect(standard.table.headerBold).toBe(false);
      expect(standard.table.headerFill).not.toBe(standard.table.fill);
      expect(standard.tableSurface.rimColors).not.toBeNull();
      expect(standard.tableSurface.shadow).not.toBeNull();
      expect(standard.tableSurface.fillColors.length).toBeGreaterThanOrEqual(2);
      expect(standard.codeBlockSurface.rimColors).not.toBeNull();
      expect(standard.codeBlockSurface.shadow).not.toBeNull();
      expect(standard.pill.surface.rimColors).not.toBeNull();
      expect(standard.pill.surface.shadow).not.toBeNull();
      expect(standard.pill.iconColor).toBe(colors["--color-icon-muted"]);

      expect(flat.composer.borderColor).toBe("transparent");
      expect(flat.bubble.borderColor).toBe("transparent");
      expect(flat.tableSurface.rimColors).toBeNull();
      expect(flat.tableSurface.shadow).toBeNull();
      expect(flat.pill.surface.rimColors).toBeNull();
      expect(flat.pill.surface.shadow).toBeNull();
      expect(flat.table.columnRules).toBe(false);
      expect(flat.table.headerBold).toBe(true);
      expect(flat.table.headerFill).not.toBe(flat.table.fill);

      expect(soft.card.borderColor).toBe("transparent");
      expect(soft.composer.borderColor).toBe("transparent");
      expect(soft.tableSurface.rimColors).toBeNull();
      expect(soft.tableSurface.shadow).not.toBeNull();
      expect(soft.tableSurface.fillColors.length).toBeGreaterThanOrEqual(2);
      expect(soft.shadowOpacity).toBeGreaterThan(0);

      expect(gloss.shadowOpacity).toBeGreaterThan(0);
      expect(gloss.tableSurface.rimColors).not.toBeNull();
      expect(gloss.tableSurface.topHighlightColor).not.toBeNull();
      expect(gloss.pill.surface.fillColors).toHaveLength(4);
      expect(gloss.primaryFill).toBeUndefined();
      expect(accentGloss.primaryFill).toBeDefined();
      expect(accentGloss.selectionFill).toBeDefined();
      expect(accentGloss.pill.foregroundColor).toBe("#ffffff");

      expect(outline.card.backgroundColor).not.toBe("transparent");
      expect(outline.bubble.backgroundColor).not.toBe("transparent");
      expect(outline.tableSurface.rimColors).not.toBeNull();
      expect(outline.tableSurface.shadow).toBeNull();
      expect(outline.shadowOpacity).toBe(0);
      expect(outline.card.borderTopColor).not.toBe(outline.card.borderColor);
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
