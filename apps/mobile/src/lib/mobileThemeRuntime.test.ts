import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));

import {
  createMobileThemeRuntimeOperations,
  resolveActiveThemeVariableOverrides,
  type MobileThemeRuntimeState,
  type MobileUniwindThemeName,
} from "./mobileThemeRuntime";
import { getMobileThemeRuntimeVariables } from "./mobileThemeVariables";

const iosDarkDefault: MobileThemeRuntimeState = {
  baseFontSize: 16,
  fontId: "system",
  monoFontId: "system",
  themeId: "t3-code",
  themeAppearance: "dark",
  themeMode: "system",
};

const iosLightDefault: MobileThemeRuntimeState = {
  ...iosDarkDefault,
  themeAppearance: "light",
};

describe("mobileThemeRuntime", () => {
  it("emits no operations on cold start for iOS dark default theme", () => {
    const operations = createMobileThemeRuntimeOperations(null, iosDarkDefault, new Map(), "ios");
    expect(operations).toEqual([]);
  });

  it("updates only the active theme with platform color diffs on iOS light cold start", () => {
    const operations = createMobileThemeRuntimeOperations(null, iosLightDefault, new Map(), "ios");
    expect(operations).toHaveLength(1);
    expect(operations[0]).toMatchObject({
      kind: "update-variables",
      themeName: "light",
    });
    const updateOp = operations[0];
    if (updateOp?.kind === "update-variables") {
      expect(Object.keys(updateOp.variables).sort()).toEqual([
        "--color-drawer",
        "--color-drawer-foreground-muted",
        "--color-header",
        "--color-thread-selected",
        "--color-thread-selected-foreground-muted",
      ]);
    }
  });

  it("keeps Uniwind in adaptive system mode and skips re-applying cached theme overrides", () => {
    const applied = new Map<MobileUniwindThemeName, Readonly<Record<string, string | number>>>();
    const first = createMobileThemeRuntimeOperations(
      iosDarkDefault,
      iosLightDefault,
      applied,
      "ios",
    );
    expect(first).toHaveLength(1);
    expect(first[0]?.kind).toBe("update-variables");
    applied.set("light", resolveActiveThemeVariableOverrides(iosLightDefault, "ios"));

    // Switching dark -> light again requires zero Uniwind operations.
    const second = createMobileThemeRuntimeOperations(
      iosDarkDefault,
      iosLightDefault,
      applied,
      "ios",
    );
    expect(second).toEqual([]);
  });

  it("re-asserts forced native appearance after switching to a named theme", () => {
    const operations = createMobileThemeRuntimeOperations(
      iosDarkDefault,
      { ...iosDarkDefault, themeId: "grove", themeMode: "dark" },
      new Map(),
      "ios",
    );
    expect(operations).toEqual([
      { kind: "set-theme", theme: "grove-dark" },
      { kind: "set-appearance-mode", appearance: "dark", themeMode: "dark" },
    ]);
  });

  it("swaps font variables only on the active theme and restores CSS defaults on reset", () => {
    const applied = new Map<MobileUniwindThemeName, Readonly<Record<string, string | number>>>();
    const customFontState: MobileThemeRuntimeState = {
      ...iosDarkDefault,
      fontId: "dm-sans",
      monoFontId: "meslo",
    };

    const setOps = createMobileThemeRuntimeOperations(
      iosDarkDefault,
      customFontState,
      applied,
      "ios",
    );
    expect(setOps).toEqual([
      {
        kind: "update-variables",
        themeName: "dark",
        variables: {
          "--font-sans": "DMSans-Regular",
          "--font-medium": "DMSans-Medium",
          "--font-bold": "DMSans-Bold",
          "--font-mono": "MesloLGS-NF-Regular",
        },
      },
    ]);
    applied.set("dark", resolveActiveThemeVariableOverrides(customFontState, "ios"));

    const resetOps = createMobileThemeRuntimeOperations(
      customFontState,
      iosDarkDefault,
      applied,
      "ios",
    );
    expect(resetOps).toEqual([
      {
        kind: "update-variables",
        themeName: "dark",
        variables: {
          "--font-sans": "System",
          "--font-medium": "System",
          "--font-bold": "System",
          "--font-mono": "ui-monospace",
        },
      },
    ]);
  });

  it("lazily applies custom text scale when switching to a previously untouched theme", () => {
    const applied = new Map<MobileUniwindThemeName, Readonly<Record<string, string | number>>>();
    const enlargedDark: MobileThemeRuntimeState = { ...iosDarkDefault, baseFontSize: 18 };
    applied.set("dark", resolveActiveThemeVariableOverrides(enlargedDark, "ios"));

    const enlargedGroveDark: MobileThemeRuntimeState = {
      ...enlargedDark,
      themeId: "grove",
    };
    const ops = createMobileThemeRuntimeOperations(enlargedDark, enlargedGroveDark, applied, "ios");
    expect(ops).toEqual([
      { kind: "set-theme", theme: "grove-dark" },
      expect.objectContaining({
        kind: "update-variables",
        themeName: "grove-dark",
        variables: expect.objectContaining({ "--text-base": 18 }),
      }),
    ]);
  });

  it("applies dynamic Material You color overrides and restores defaults when leaving Material You", () => {
    const applied = new Map<MobileUniwindThemeName, Readonly<Record<string, string | number>>>();
    const base = getMobileThemeRuntimeVariables("t3-code", "dark", "android");
    const dynamicThemeVariables = { ...base, "--color-primary": "#abcdef" };
    const materialYouState: MobileThemeRuntimeState = {
      baseFontSize: 16,
      fontId: "dm-sans",
      monoFontId: "system",
      themeId: "material-you",
      themeAppearance: "dark",
      themeMode: "system",
      dynamicThemeVariables,
    };

    const enterOps = createMobileThemeRuntimeOperations(null, materialYouState, applied, "android");
    expect(enterOps).toEqual([
      expect.objectContaining({
        kind: "update-variables",
        themeName: "dark",
        variables: expect.objectContaining({ "--color-primary": "#abcdef" }),
      }),
    ]);
    applied.set("dark", resolveActiveThemeVariableOverrides(materialYouState, "android"));

    const leaveState: MobileThemeRuntimeState = {
      ...materialYouState,
      themeId: "t3-code",
      dynamicThemeVariables: null,
    };
    const leaveOps = createMobileThemeRuntimeOperations(
      materialYouState,
      leaveState,
      applied,
      "android",
    );
    expect(leaveOps).toEqual([
      {
        kind: "update-variables",
        themeName: "dark",
        variables: { "--color-primary": base["--color-primary"] },
      },
    ]);
  });
});
