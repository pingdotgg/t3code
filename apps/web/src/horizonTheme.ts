import type { ThemeColors, ThemeDefinition } from "@t3tools/shared/themePalettes";

import horizonPlanetSmoothUrl from "./assets/horizon-planet-smooth.webp";
import horizonPlanetUrl from "./assets/horizon-planet.png";

const HORIZON_LIGHT_COLORS: ThemeColors = {
  canvas: "#fafafb",
  chrome: "#fafafb",
  toolbar: "#fafafb",
  toolbarForeground: "#1d1e21",
  toolbarBorder: "#fafafb",
  toolbarControl: "#e6e7e9",
  toolbarControlForeground: "#1d1e21",
  toolbarControlHover: "#ededef",
  surface: "#fafafb",
  surfaceRaised: "#ffffff",
  surfaceOverlay: "#ffffff",
  text: "#1d1e21",
  textMuted: "#67696d",
  border: "#e8e9eb",
  input: "#dcdde0",
  focus: "#a3a5a9",
  accent: "#1d1e21",
  accentForeground: "#fafafb",
  secondary: "#e6e7e9",
  secondaryForeground: "#1d1e21",
  muted: "#f1f1f3",
  mutedForeground: "#6b6d71",
  placeholder: "#6f7175",
  secondaryLabel: "#6b6d71",
  iconMuted: "#85878b",
  error: "#cf4038",
  errorForeground: "#b5322b",
  errorSurface: "#fceceb",
  warning: "#b07a10",
  warningForeground: "#8a5d06",
  warningSurface: "#fbf3df",
  update: "#e6e7e9",
  updateForeground: "#1d1e21",
  updateSurface: "#f1f1f3",
  accentSurface: "#f1f1f3",
  accentSurfaceForeground: "#1d1e21",
  messageSurface: "#eeeef0",
  messageForeground: "#1d1e21",
  messageAction: "#e6e7e9",
  messageActionForeground: "#1d1e21",
  messageActionHover: "#dadbde",
  codeBackground: "#f4f4f6",
  codeForeground: "#2b2c30",
  searchMatchBackground: "#e6e7e9",
  searchMatchForeground: "#1d1e21",
  searchMatchActiveBackground: "#c9cbcf",
  searchMatchActiveForeground: "#0c0d0f",
  sidebar: "#fafafb",
  sidebarForeground: "#45474b",
  sidebarMutedForeground: "#67696d",
  sidebarControlSurface: "#f1f1f3",
  sidebarRowHover: "#f8f8fa",
  sidebarRowActive: "#f5f5f7",
  sidebarRowSelected: "#f6f6f8",
  sidebarBorder: "#fafafb",
  terminalBackground: "#fafafb",
  terminalForeground: "#2b2c30",
  terminalCursor: "#1d1e21",
  terminalSelection: "#dcdde0",
  terminalScrollbar: "#ededef",
  terminalScrollbarHover: "#d2d4d7",
};

const HORIZON_DARK_COLORS: ThemeColors = {
  canvas: "#0c0d0f",
  chrome: "#0c0d0f",
  toolbar: "#0c0d0f",
  toolbarForeground: "#e1e2e4",
  toolbarBorder: "#0c0d0f",
  toolbarControl: "#2f3131",
  toolbarControlForeground: "#e1e2e4",
  toolbarControlHover: "#232427",
  surface: "#0c0d0f",
  surfaceRaised: "#16171a",
  surfaceOverlay: "#1a1b1e",
  text: "#e1e2e4",
  textMuted: "#87898a",
  border: "#1c1d20",
  input: "#2a2b2f",
  focus: "#5a5c60",
  accent: "#e1e2e4",
  accentForeground: "#0c0d0f",
  secondary: "#2f3134",
  secondaryForeground: "#e1e2e4",
  muted: "#16171a",
  mutedForeground: "#87898a",
  placeholder: "#76777a",
  secondaryLabel: "#7a7b7e",
  iconMuted: "#6b6d70",
  error: "#e5726b",
  errorForeground: "#f08a83",
  errorSurface: "#2a1615",
  warning: "#e8c46a",
  warningForeground: "#e8c46a",
  warningSurface: "#2a2414",
  update: "#2f3134",
  updateForeground: "#e1e2e4",
  updateSurface: "#1a1b1e",
  accentSurface: "#292a2e",
  accentSurfaceForeground: "#f1f2f4",
  messageSurface: "#1d1e21",
  messageForeground: "#e8e9eb",
  messageAction: "#2f3134",
  messageActionForeground: "#e1e2e4",
  messageActionHover: "#3a3c40",
  codeBackground: "#121316",
  codeForeground: "#d4d5d8",
  searchMatchBackground: "#2f3134",
  searchMatchForeground: "#e1e2e4",
  searchMatchActiveBackground: "#4a4c50",
  searchMatchActiveForeground: "#fafbfc",
  sidebar: "#0c0d0f",
  sidebarForeground: "#b6b7bb",
  sidebarMutedForeground: "#6b6d70",
  sidebarControlSurface: "#16171a",
  sidebarRowHover: "#141517",
  sidebarRowActive: "#1a1b1e",
  sidebarRowSelected: "#16171a",
  sidebarBorder: "#0c0d0f",
  terminalBackground: "#0c0d0f",
  terminalForeground: "#d4d5d8",
  terminalCursor: "#e1e2e4",
  terminalSelection: "#2f3134",
  terminalScrollbar: "#16171a",
  terminalScrollbarHover: "#2f3134",
};

const HORIZON_CSS = `
:root {
  --control-on: var(--app-theme-accent);
  --control-on-foreground: var(--app-theme-accent-foreground);
  --horizon-composer-shadow: 0 0 0 1px #0c0d0f0f, 0 12px 34px -10px #0c0d0f24;
  --horizon-send: #55575b;
  --horizon-card-line: rgb(12 13 15 / 0.07);
  --horizon-popup-line: rgb(12 13 15 / 0.09);
  --horizon-bubble-line: rgb(12 13 15 / 0.04);
  --horizon-under-composer: #85878b;
  --horizon-bubble: #eeeef0;
  --horizon-scrollbar: #dcdde0;
}
:root.dark {
  --horizon-composer-shadow: 0 12px 34px -6px #000b, inset 0 1px 2px #ffffff09;
  --horizon-send: #828487;
  --horizon-card-line: rgb(255 255 255 / 0.055);
  --horizon-popup-line: rgb(255 255 255 / 0.06);
  --horizon-bubble-line: rgb(255 255 255 / 0.04);
  --horizon-under-composer: #555659;
  --horizon-bubble: #1a1b1e;
  --horizon-scrollbar: #232427;
}

[data-workspace-area="conversation"] { background: var(--app-theme-canvas) !important; }
.messages-timeline-scroll, [data-chat-composer-form], [data-chat-header] { background: transparent !important; }
[data-chat-canvas]:has([data-chat-composer-stack] h1) [data-thread-details-card]:not([role="dialog"]) { display: none !important; }
[data-chat-composer-stack] h1 { color: var(--app-theme-text); }
[data-slot="composer-shell"] { --chat-composer-contrast-outline: transparent !important; --chat-composer-highlight: transparent !important; }
/* Attached banners sit above the card, so the space around them stays clear. */
[data-slot="composer-host"]:not(:has([data-composer-banner-surface="attached"])),
[data-slot="composer-host"]:has([data-composer-banner-surface="attached"]) [data-chat-composer-main-surface] {
  background: var(--app-theme-surface-raised) !important;
  border: 0 !important;
  border-radius: 16px !important;
  box-shadow: var(--horizon-composer-shadow) !important;
}
[data-chat-composer-form] .text-placeholder { color: var(--app-theme-placeholder) !important; }
[data-chat-composer-form] { --placeholder: var(--app-theme-placeholder) !important; --muted-foreground: var(--app-theme-muted-foreground) !important; }
[data-chat-composer-stack] [data-slot="composer-shell"] + div { --muted-foreground: var(--horizon-under-composer) !important; }
[data-chat-composer-form] button[type="submit"] {
  background: var(--app-theme-secondary) !important;
  color: var(--horizon-send) !important;
  border: none !important;
  box-shadow: none !important;
}
[data-chat-composer-form] button[type="submit"]:hover { background: var(--app-theme-message-action-hover) !important; }

[data-user-message-bubble] { background: var(--horizon-bubble) !important; border: 1px solid var(--horizon-bubble-line); }
[data-thread-details-card] { border-color: var(--horizon-card-line) !important; }
[data-slot="menu-popup"], [data-slot="popover-popup"]:not([data-workspace-area="details"]), [data-slot="dialog-popup"] {
  background: var(--app-theme-surface-raised) !important;
  border: 1px solid var(--horizon-popup-line) !important;
}
svg.lucide { stroke-width: 1.75; }
::-webkit-scrollbar { width: 8px; height: 8px; }
::-webkit-scrollbar-thumb { background: var(--horizon-scrollbar); border-radius: 8px; }
`;

const HORIZON_PLANET_CSS = `/* A dithered Earth limb behind the conversation. */
:root { --horizon-rgb: 250 250 251; }
:root.dark { --horizon-rgb: 12 13 15; }
[data-workspace-area="conversation"] {
  background: var(--app-theme-canvas) !important;
  isolation: isolate;
  --horizon-gutter: 3rem;
  --horizon-extra: -3rem;
  --horizon-feather: clamp(14rem, 24vw, 29rem);
  --horizon-dim: rgb(var(--horizon-rgb) / 0.92);
}
:root.dark [data-workspace-area="conversation"] {
  background: var(--app-theme-canvas) var(--theme-background-image, none) center bottom / cover no-repeat !important;
}
/* Light: the same image inverted to dark dots. The brightness maps its base onto the canvas. */
:root:not(.dark) [data-workspace-area="conversation"]::after {
  content: "";
  position: absolute;
  inset: 0;
  z-index: -2;
  pointer-events: none;
  background: var(--theme-background-image, none) center bottom / cover no-repeat;
  filter: grayscale(1) invert(1) brightness(1.033);
  opacity: 0.7;
}
@media (max-width: 639px) {
  [data-workspace-area="conversation"] { --horizon-gutter: 0.75rem; --horizon-extra: -2rem; --horizon-feather: 10rem; }
}

/* Darker band behind the content column. Same box as T3's chat lane:
   min(available width, --chat-content-max-width), centred and shifted by the lane insets
   (inherited from the chat canvas), so it follows the chat width setting, side panels and
   window size. Painted above the background image, below the content. */
[data-workspace-area="conversation"]::before {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  z-index: -1;
  pointer-events: none;
  --horizon-lane: min(
    calc(100% - 2 * var(--horizon-gutter) - var(--chat-lane-inset-start, 0px) - var(--chat-lane-inset-end, 0px)),
    var(--chat-content-max-width, 46rem)
  );
  width: calc(var(--horizon-lane) + 2 * (var(--horizon-extra) + var(--horizon-feather)));
  left: calc(
    50% + (var(--chat-lane-inset-start, 0px) - var(--chat-lane-inset-end, 0px)) / 2
      - var(--horizon-lane) / 2 - var(--horizon-extra) - var(--horizon-feather)
  );
  background: linear-gradient(
    to right,
    rgb(var(--horizon-rgb) / 0.000) calc(var(--horizon-feather) * 0),
    rgb(var(--horizon-rgb) / 0.023) calc(var(--horizon-feather) * 0.1),
    rgb(var(--horizon-rgb) / 0.088) calc(var(--horizon-feather) * 0.2),
    rgb(var(--horizon-rgb) / 0.190) calc(var(--horizon-feather) * 0.3),
    rgb(var(--horizon-rgb) / 0.318) calc(var(--horizon-feather) * 0.4),
    rgb(var(--horizon-rgb) / 0.460) calc(var(--horizon-feather) * 0.5),
    rgb(var(--horizon-rgb) / 0.602) calc(var(--horizon-feather) * 0.6),
    rgb(var(--horizon-rgb) / 0.730) calc(var(--horizon-feather) * 0.7),
    rgb(var(--horizon-rgb) / 0.832) calc(var(--horizon-feather) * 0.8),
    rgb(var(--horizon-rgb) / 0.897) calc(var(--horizon-feather) * 0.9),
    var(--horizon-dim) calc(var(--horizon-feather) * 1),
    var(--horizon-dim) calc(100% - var(--horizon-feather) * 1),
    rgb(var(--horizon-rgb) / 0.897) calc(100% - var(--horizon-feather) * 0.9),
    rgb(var(--horizon-rgb) / 0.832) calc(100% - var(--horizon-feather) * 0.8),
    rgb(var(--horizon-rgb) / 0.730) calc(100% - var(--horizon-feather) * 0.7),
    rgb(var(--horizon-rgb) / 0.602) calc(100% - var(--horizon-feather) * 0.6),
    rgb(var(--horizon-rgb) / 0.460) calc(100% - var(--horizon-feather) * 0.5),
    rgb(var(--horizon-rgb) / 0.318) calc(100% - var(--horizon-feather) * 0.4),
    rgb(var(--horizon-rgb) / 0.190) calc(100% - var(--horizon-feather) * 0.3),
    rgb(var(--horizon-rgb) / 0.088) calc(100% - var(--horizon-feather) * 0.2),
    rgb(var(--horizon-rgb) / 0.023) calc(100% - var(--horizon-feather) * 0.1),
    rgb(var(--horizon-rgb) / 0.000) calc(100% - var(--horizon-feather) * 0)
  );
}
/* New chat: the composer sits at 50% - 5rem. Start the band there and fade it in downward,
   so nothing above the composer is darkened. */
[data-chat-canvas]:has([data-chat-composer-stack] h1) [data-workspace-area="conversation"]::before {
  top: calc(50% - 5rem);
  -webkit-mask-image: linear-gradient(to bottom, transparent, rgb(0 0 0 / 0.15) 4rem, rgb(0 0 0 / 0.85) 12rem, #000 16rem);
  mask-image: linear-gradient(to bottom, transparent, rgb(0 0 0 / 0.15) 4rem, rgb(0 0 0 / 0.85) 12rem, #000 16rem);
}
@media (max-height: 34rem) {
  [data-chat-canvas]:has([data-chat-composer-stack] h1) [data-workspace-area="conversation"]::before { top: calc(100% - 12rem); }
}
`;

/** What a client that never picked a theme shows. */
export const HORIZON_THEME: ThemeDefinition = {
  id: "horizon-default",
  // oxlint-disable-next-line t3code/no-untranslated-copy -- a theme name, like the other built-in themes
  label: "Horizon",
  // Settings shows a collection as one card, with its themes as variants.
  // oxlint-disable-next-line t3code/no-untranslated-copy -- the theme name again
  collection: { id: "horizon", label: "Horizon" },
  appearance: "light",
  colors: HORIZON_LIGHT_COLORS,
  variants: { dark: HORIZON_DARK_COLORS },
  css: HORIZON_CSS,
};

/** Horizon with a picture behind the chat. */
export const HORIZON_PLANET_THEME: ThemeDefinition = {
  ...HORIZON_THEME,
  // The id of the published theme this replaced, so a client that picked that one keeps its look.
  id: "horizon-ii",
  // oxlint-disable-next-line t3code/no-untranslated-copy -- a theme name, like the other built-in themes
  label: "Planet",
  css: HORIZON_CSS + HORIZON_PLANET_CSS,
};

/** Pictures that ship with the app. Theme CSS cannot load files, so it reads them from a variable. */
export const BUNDLED_THEME_BACKGROUNDS: ReadonlyMap<
  string,
  { readonly dithered: string; readonly smooth: string }
> = new Map([
  [HORIZON_PLANET_THEME.id, { dithered: horizonPlanetUrl, smooth: horizonPlanetSmoothUrl }],
]);
