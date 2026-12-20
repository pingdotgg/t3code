import { describe, expect, it } from "vite-plus/test";
import {
  BUILT_IN_THEMES,
  T3_CHAT_THEME,
  T3_CODE_LIGHT_THEME_COLORS,
  T3_CODE_DARK_THEME_COLORS,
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
  getMobileThemeVariables,
  mobileHtmlRenderTheme,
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
      const colors = theme
        ? getThemeColorsForAppearance(theme, appearance)!
        : appearance === "dark"
          ? T3_CODE_DARK_THEME_COLORS
          : T3_CODE_LIGHT_THEME_COLORS;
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
              ).toBeGreaterThanOrEqual(1.2);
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

  it.each(["dark", "light"] as const)(
    "maps Material You variables, canvas selection, and fallback in mobileHtmlRenderTheme (%s)",
    (appearance) => {
      const dark = appearance === "dark";
      const overrides = {
        "--color-screen": dark ? "#11140f" : "#f8faf0",
        "--color-thread-canvas": dark ? "#191d17" : "#f1f4e8",
        "--color-foreground": dark ? "#e1e4da" : "#191d17",
        "--color-foreground-secondary": dark ? "#c3c8bc" : "#43483f",
        "--color-subtle": dark ? "#22261f" : "#e5e9dc",
        "--color-foreground-muted": dark ? "#b9beb2" : "#4d5249",
        "--color-card": dark ? "#1d211b" : "#edf1e4",
        "--color-card-alt": dark ? "#272c25" : "#e2e6da",
        "--color-border": dark ? "#43483f" : "#c3c8bc",
        "--color-input-border": dark ? "#8d9387" : "#73796e",
        "--color-focus": dark ? "#a1d39a" : "#3b6939",
        "--color-primary": dark ? "#a1d39a" : "#3b6939",
        "--color-primary-foreground": dark ? "#0a390f" : "#ffffff",
        "--color-inline-skill-background": dark ? "#1f4e53" : "#bcebef",
        "--color-inline-skill-foreground": dark ? "#bcebef" : "#002022",
        "--color-secondary": dark ? "#3b4b38" : "#d5e8cf",
        "--color-secondary-foreground": dark ? "#d5e8cf" : "#111f0f",
        "--color-danger": dark ? "#93000a" : "#ffdad6",
        "--color-danger-foreground": dark ? "#ffdad6" : "#410002",
        "--color-md-code-bg": dark ? "#2a2f28" : "#e0e4d8",
        "--color-md-code-text": dark ? "#dce1d6" : "#1d211b",
      };
      const variables = getMobileThemeVariables(DEFAULT_MOBILE_THEME_ID, appearance, overrides);
      const fromScreen = mobileHtmlRenderTheme({
        themeId: "material-you",
        appearance,
        variables,
        systemColors: true,
        canvasVariable: "--color-screen",
      });
      expect(fromScreen.variables).toMatchObject({
        "--background": overrides["--color-screen"],
        "--foreground": overrides["--color-foreground"],
        "--muted": overrides["--color-subtle"],
        "--muted-foreground": overrides["--color-foreground-muted"],
        "--card": overrides["--color-card"],
        "--popover": overrides["--color-card-alt"],
        "--border": overrides["--color-border"],
        "--input": overrides["--color-input-border"],
        "--ring": overrides["--color-focus"],
        "--primary": overrides["--color-primary"],
        "--primary-foreground": overrides["--color-primary-foreground"],
        "--accent": overrides["--color-primary"],
        "--accent-foreground": overrides["--color-primary-foreground"],
        "--accent-surface": overrides["--color-inline-skill-background"],
        "--accent-surface-foreground": overrides["--color-inline-skill-foreground"],
        "--secondary": overrides["--color-secondary"],
        "--secondary-foreground": overrides["--color-secondary-foreground"],
        "--destructive-surface": overrides["--color-danger"],
        "--destructive-foreground": overrides["--color-danger-foreground"],
        "--code-background": overrides["--color-md-code-bg"],
        "--code-foreground": overrides["--color-md-code-text"],
      });
      const fromThreadCanvas = mobileHtmlRenderTheme({
        themeId: "material-you",
        appearance,
        variables,
        systemColors: true,
        canvasVariable: "--color-thread-canvas",
      });
      expect(fromThreadCanvas.variables["--background"]).toBe(overrides["--color-thread-canvas"]);
      const fallback = mobileHtmlRenderTheme({
        themeId: "material-you",
        appearance,
        variables: getMobileThemeVariables(DEFAULT_MOBILE_THEME_ID, appearance),
        systemColors: false,
        canvasVariable: "--color-screen",
      });
      expect(fallback.variables["--card"]).toBe(
        getMobileThemeVariables(DEFAULT_MOBILE_THEME_ID, appearance)["--color-card"],
      );
      expect(fallback.variables["--primary"]).not.toBe(overrides["--color-primary"]);
    },
  );
});
