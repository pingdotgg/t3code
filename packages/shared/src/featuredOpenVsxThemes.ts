import { msg } from "gt-i18n";

import type { ThemePreviewColors } from "./themePreview.ts";
import type { ThemeAppearance } from "./themePalettes.ts";

export type FeaturedOpenVsxTheme = Readonly<{
  /** The extension's `namespace.name` on Open VSX. */
  id: string;
  name: string;
  description: string;
  previews: Partial<Readonly<Record<ThemeAppearance, ThemePreviewColors>>>;
}>;

/**
 * Popular themes to show before anyone searches, without a request. Only the look is kept here:
 * adding one reads the extension's current version from Open VSX.
 */
export const FEATURED_OPEN_VSX_THEMES: ReadonlyArray<FeaturedOpenVsxTheme> = [
  {
    id: "zhuangtongfa.material-theme",
    name: "One Dark Pro",
    description: msg("Atom's classic dark theme"),
    previews: {
      dark: {
        canvas: "oklch(0.292519 0.015665 264.297)",
        accent: "oklch(0.386711 0.02514 266.92)",
        messageAction: "oklch(0.396661 0.02386 262.841)",
      },
    },
  },
  {
    id: "Catppuccin.catppuccin-vsc",
    name: "Catppuccin",
    description: msg("Soothing pastels"),
    previews: {
      light: {
        canvas: "oklch(0.957761 0.005767 264.532)",
        accent: "oklch(0.55467 0.250346 297.016)",
        messageAction: "oklch(0.55467 0.250346 297.016)",
      },
      dark: {
        canvas: "oklch(0.242867 0.030357 283.911)",
        accent: "oklch(0.787146 0.11867 304.769)",
        messageAction: "oklch(0.787146 0.11867 304.769)",
      },
    },
  },
  {
    id: "GitHub.github-vscode-theme",
    name: "GitHub",
    description: msg("The colors of github.com"),
    previews: {
      light: {
        canvas: "oklch(1 0 0)",
        accent: "oklch(0.539924 0.190584 257.481)",
        messageAction: "oklch(0.551745 0.145045 148.215)",
      },
      dark: {
        canvas: "oklch(0.176285 0.014021 258.357)",
        accent: "oklch(0.56859 0.202266 259.668)",
        messageAction: "oklch(0.546037 0.147429 146.258)",
      },
    },
  },
  {
    id: "dracula-theme.theme-dracula",
    name: "Dracula",
    description: msg("Purple and pink on dark"),
    previews: {
      dark: {
        canvas: "oklch(0.288229 0.022103 277.509)",
        accent: "oklch(0.559814 0.080274 270.086)",
        messageAction: "oklch(0.402798 0.032162 277.832)",
      },
    },
  },
  {
    id: "jdinhlife.gruvbox",
    name: "Gruvbox",
    description: msg("Warm and retro"),
    previews: {
      light: {
        canvas: "oklch(0.955523 0.055459 96.155)",
        accent: "oklch(0.894146 0.056589 89.24)",
        messageAction: "oklch(0.76604 0.040825 153.274)",
      },
      dark: {
        canvas: "oklch(0.276848 0 0)",
        accent: "oklch(0.344068 0.006603 48.523)",
        messageAction: "oklch(0.432479 0.037562 198.357)",
      },
    },
  },
  {
    id: "teabyii.ayu",
    name: "Ayu",
    description: msg("Simple and bright"),
    previews: {
      light: {
        canvas: "oklch(0.991069 0 0)",
        accent: "oklch(0.752957 0.161851 66.557)",
        messageAction: "oklch(0.752957 0.161851 66.557)",
      },
      dark: {
        canvas: "oklch(0.190959 0.01749 264.028)",
        accent: "oklch(0.796829 0.129849 82.168)",
        messageAction: "oklch(0.796829 0.129849 82.168)",
      },
    },
  },
  {
    id: "enkia.tokyo-night",
    name: "Tokyo Night",
    description: msg("City lights at night"),
    previews: {
      light: {
        canvas: "oklch(0.928929 0.008142 278.631)",
        accent: "oklch(0.535373 0.121418 260.294)",
        messageAction: "oklch(0.535373 0.121418 260.294)",
      },
      dark: {
        canvas: "oklch(0.226288 0.021374 280.487)",
        accent: "oklch(0.282165 0.029538 278.789)",
        messageAction: "oklch(0.448215 0.109278 266.064)",
      },
    },
  },
  {
    id: "mvllow.rose-pine",
    name: "Rosé Pine",
    description: msg("Soft, muted rose"),
    previews: {
      light: {
        canvas: "oklch(0.969872 0.011322 71.9)",
        accent: "oklch(0.937589 0.008457 56.309)",
        messageAction: "oklch(0.695735 0.105774 23.033)",
      },
      dark: {
        canvas: "oklch(0.213355 0.025466 291.131)",
        accent: "oklch(0.286141 0.029117 290.157)",
        messageAction: "oklch(0.836274 0.05441 21.141)",
      },
    },
  },
  {
    id: "arcticicestudio.nord-visual-studio-code",
    name: "Nord",
    description: msg("Arctic blues"),
    previews: {
      dark: {
        canvas: "oklch(0.324374 0.022945 264.182)",
        accent: "oklch(0.379212 0.028973 266.471)",
        messageAction: "oklch(0.74766 0.059425 217.269)",
      },
    },
  },
  {
    id: "sainnhe.everforest",
    name: "Everforest",
    description: msg("Calm forest greens"),
    previews: {
      light: {
        canvas: "oklch(0.973528 0.026053 90.095)",
        accent: "oklch(0.72046 0.121727 125.187)",
        messageAction: "oklch(0.72046 0.121727 125.187)",
      },
      dark: {
        canvas: "oklch(0.32387 0.01528 240.422)",
        accent: "oklch(0.773207 0.090629 125.783)",
        messageAction: "oklch(0.773207 0.090629 125.783)",
      },
    },
  },
];
