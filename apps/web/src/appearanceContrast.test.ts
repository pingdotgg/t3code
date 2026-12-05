import type { AppearanceContrast } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import { applyAppearanceContrast } from "./appearanceContrast";

function readContrastProperties(contrast: AppearanceContrast): Record<string, string> {
  const properties: Record<string, string> = {};
  const fakeRoot = {
    style: {
      setProperty: (name: string, value: string) => {
        properties[name] = value;
      },
    },
  } as unknown as HTMLElement;
  applyAppearanceContrast(fakeRoot, contrast);
  return properties;
}

describe("applyAppearanceContrast", () => {
  it.each<{
    contrast: AppearanceContrast;
    expected: Record<string, string>;
  }>([
    {
      contrast: 50 as AppearanceContrast,
      expected: {
        "--appearance-contrast-base": "50%",
        "--appearance-contrast-boost": "0%",
        "--appearance-contrast-border-boost": "0%",
        "--appearance-contrast-surface-boost": "0%",
      },
    },
    {
      contrast: 100 as AppearanceContrast,
      expected: {
        "--appearance-contrast-base": "100%",
        "--appearance-contrast-boost": "0%",
        "--appearance-contrast-border-boost": "0%",
        "--appearance-contrast-surface-boost": "0%",
      },
    },
    {
      contrast: 150 as AppearanceContrast,
      expected: {
        "--appearance-contrast-base": "100%",
        "--appearance-contrast-boost": "50%",
        "--appearance-contrast-border-boost": "25%",
        "--appearance-contrast-surface-boost": "12.5%",
      },
    },
    {
      contrast: 200 as AppearanceContrast,
      expected: {
        "--appearance-contrast-base": "100%",
        "--appearance-contrast-boost": "100%",
        "--appearance-contrast-border-boost": "50%",
        "--appearance-contrast-surface-boost": "25%",
      },
    },
  ])("computes contrast CSS properties for $contrast%", ({ contrast, expected }) => {
    expect(readContrastProperties(contrast)).toEqual(expected);
  });
});
