import type { ThemeDefinition } from "./themePalettes.ts";

export const CUE_THEME_ID = "cue";
/** Former separate light and dark picker entries, now part of Cue. */
export const CUE_LIGHT_THEME_ID = "cue-light";
export const CUE_DARK_THEME_ID = "cue-dark";

/**
 * Cue's built-in palette: Warm Linen Glass & Botanical Jade (light) and
 * Velvet Charcoal Glass & Sage Jade (dark). Web and desktop only; omitted from
 * BUILT_IN_THEME_IDS, which mobile renders.
 */
export const CUE_THEME: ThemeDefinition = {
  id: CUE_THEME_ID,
  label: "Cue",
  appearance: "light",
  // No pure #ffffff or #000000; links, statuses and alert borders live in apps/web/src/theme.cue.css.
  colors: {
    canvas: "oklch(0.955524 0.009852 87.472)", // #f3f0e9
    chrome: "oklch(0.955524 0.009852 87.472)", // #f3f0e9
    toolbar: "oklch(0.955524 0.009852 87.472)", // #f3f0e9
    toolbarForeground: "oklch(0.234067 0.013906 163.477)", // #18201c
    toolbarBorder: "oklch(0.90177 0.014533 84.585)", // #e3ded4
    toolbarControl: "oklch(0.979553 0.005714 84.566)", // #faf8f4
    toolbarControlForeground: "oklch(0.234067 0.013906 163.477)", // #18201c
    toolbarControlHover: "oklch(0.907867 0.014509 84.585)", // #e5e0d6
    surface: "oklch(0.979553 0.005714 84.566)", // #faf8f4
    surfaceRaised: "oklch(0.979553 0.005714 84.566)", // #faf8f4
    surfaceOverlay: "oklch(0.979553 0.005714 84.566)", // #faf8f4
    text: "oklch(0.234067 0.013906 163.477)", // #18201c
    textMuted: "oklch(0.480018 0.018525 160.073)", // #55615a
    border: "oklch(0.90177 0.014533 84.585)", // #e3ded4
    input: "oklch(0.859339 0.016386 82.791)", // #d6d0c5
    focus: "oklch(0.439573 0.077555 170.288)", // #17604c
    accent: "oklch(0.439573 0.077555 170.288)", // #17604c
    accentForeground: "oklch(0.979553 0.005714 84.566)", // #faf8f4
    secondary: "oklch(0.931632 0.012785 86.832)", // #ece8df
    secondaryForeground: "oklch(0.234067 0.013906 163.477)", // #18201c
    muted: "oklch(0.931632 0.012785 86.832)", // #ece8df
    mutedForeground: "oklch(0.480018 0.018525 160.073)", // #55615a
    placeholder: "oklch(0.540573 0.017077 157.888)", // #67726b
    secondaryLabel: "oklch(0.418377 0.019123 159.891)", // #445049
    iconMuted: "oklch(0.540573 0.017077 157.888)", // #67726b
    error: "oklch(0.472606 0.143384 30.19)", // #9c3225
    errorForeground: "oklch(0.419515 0.123284 30.14)", // #832b20
    errorSurface: "oklch(0.902688 0.024185 40.334)", // #eedad3
    warning: "oklch(0.548896 0.112417 70.534)", // #9a6412
    warningForeground: "oklch(0.435041 0.089375 69.949)", // #70470a
    warningSurface: "oklch(0.910408 0.041306 85.286)", // #eee0c3
    searchMatchBackground: "oklch(0.884044 0.095236 93.272)", // #eed88f
    searchMatchForeground: "oklch(0.234067 0.013906 163.477)", // #18201c
    searchMatchActiveBackground: "oklch(0.760899 0.133519 78.537)", // #dfa640
    searchMatchActiveForeground: "oklch(0.234067 0.013906 163.477)", // #18201c
    update: "oklch(0.439573 0.077555 170.288)", // #17604c
    updateForeground: "oklch(0.439573 0.077555 170.288)", // #17604c
    updateSurface: "oklch(0.89303 0.015996 154.443)", // #d4dfd7
    accentSurface: "oklch(0.907867 0.014509 84.585)", // #e5e0d6
    accentSurfaceForeground: "oklch(0.234067 0.013906 163.477)", // #18201c
    messageSurface: "oklch(0.922212 0.013408 152.591)", // #dfe8e1
    messageForeground: "oklch(0.234067 0.013906 163.477)", // #18201c
    messageAction: "oklch(0.439573 0.077555 170.288)", // #17604c
    messageActionForeground: "oklch(0.979553 0.005714 84.566)", // #faf8f4
    messageActionHover: "oklch(0.377418 0.067278 169.821)", // #104d3c
    codeBackground: "oklch(0.955524 0.009852 87.472)", // #f3f0e9
    codeForeground: "oklch(0.234067 0.013906 163.477)", // #18201c
    sidebar: "oklch(0.914222 0.013263 82.401)", // #e7e2d9
    sidebarForeground: "oklch(0.234067 0.013906 163.477)", // #18201c
    sidebarMutedForeground: "oklch(0.444012 0.018863 159.974)", // #4b5750
    sidebarControlSurface: "oklch(0.886483 0.014593 84.585)", // #ded9cf
    sidebarRowHover: "oklch(0.886483 0.014593 84.585)", // #ded9cf
    sidebarRowActive: "oklch(0.979553 0.005714 84.566)", // #faf8f4
    sidebarRowSelected: "oklch(0.979553 0.005714 84.566)", // #faf8f4
    sidebarBorder: "oklch(0.874743 0.016316 82.791)", // #dbd5ca
    terminalBackground: "oklch(0.955524 0.009852 87.472)", // #f3f0e9
    terminalForeground: "oklch(0.234067 0.013906 163.477)", // #18201c
    terminalCursor: "oklch(0.439573 0.077555 170.288)", // #17604c
    terminalSelection: "oklch(0.848773 0.022068 158.51)", // #c2d2c8
    terminalScrollbar: "oklch(0.803857 0.018372 81.322)", // #c5beb2
    terminalScrollbarHover: "oklch(0.688715 0.019063 81.309)", // #a19a8e
  },
  variants: {
    dark: {
      canvas: "oklch(0.234622 0.008252 264.404)", // #1c1e22
      chrome: "oklch(0.234622 0.008252 264.404)", // #1c1e22
      toolbar: "oklch(0.234622 0.008252 264.404)", // #1c1e22
      toolbarForeground: "oklch(0.948555 0.008678 264.521)", // #ebeef4
      toolbarBorder: "oklch(0.308627 0.011563 264.391)", // #2d3036
      toolbarControl: "oklch(0.268631 0.009721 268.313)", // #24262b
      toolbarControlForeground: "oklch(0.948555 0.008678 264.521)", // #ebeef4
      toolbarControlHover: "oklch(0.318383 0.014486 274.43)", // #30323a
      surface: "oklch(0.268631 0.009721 268.313)", // #24262b
      surfaceRaised: "oklch(0.289508 0.011287 271.006)", // #292b31
      surfaceOverlay: "oklch(0.31045 0.014582 274.409)", // #2e3038
      text: "oklch(0.948555 0.008678 264.521)", // #ebeef4
      textMuted: "oklch(0.704731 0.018773 264.447)", // #9aa0ac
      border: "oklch(0.308627 0.011563 264.391)", // #2d3036
      input: "oklch(0.367907 0.014303 269.297)", // #3c3f47
      focus: "oklch(0.73051 0.077321 170.649)", // #74b8a1
      accent: "oklch(0.73051 0.077321 170.649)", // #74b8a1
      accentForeground: "oklch(0.21639 0.014399 172.474)", // #131c19
      secondary: "oklch(0.293551 0.011247 271.014)", // #2a2c32
      secondaryForeground: "oklch(0.948555 0.008678 264.521)", // #ebeef4
      muted: "oklch(0.293551 0.011247 271.014)", // #2a2c32
      mutedForeground: "oklch(0.704731 0.018773 264.447)", // #9aa0ac
      placeholder: "oklch(0.678659 0.018956 264.441)", // #9298a4
      secondaryLabel: "oklch(0.752337 0.015834 260.726)", // #a9afb9
      iconMuted: "oklch(0.678659 0.018956 264.441)", // #9298a4
      error: "oklch(0.721931 0.106456 29.308)", // #e08b7e
      errorForeground: "oklch(0.78279 0.081905 30.361)", // #e8a599
      errorSurface: "oklch(0.297687 0.027528 26.009)", // #3a2826
      warning: "oklch(0.741968 0.105527 78.067)", // #d0a35a
      warningForeground: "oklch(0.799972 0.09182 81.201)", // #dcb878
      warningSurface: "oklch(0.306794 0.026951 78.476)", // #372e20
      searchMatchBackground: "oklch(0.413989 0.052023 88.594)", // #574a29
      searchMatchForeground: "oklch(0.948555 0.008678 264.521)", // #ebeef4
      searchMatchActiveBackground: "oklch(0.741968 0.105527 78.067)", // #d0a35a
      searchMatchActiveForeground: "oklch(0.200874 0.008119 274.503)", // #15161a
      update: "oklch(0.73051 0.077321 170.649)", // #74b8a1
      updateForeground: "oklch(0.776959 0.072889 170.817)", // #86c6b0
      updateSurface: "oklch(0.327073 0.019256 180.486)", // #2a3835
      accentSurface: "oklch(0.318383 0.014486 274.43)", // #30323a
      accentSurfaceForeground: "oklch(0.948555 0.008678 264.521)", // #ebeef4
      messageSurface: "oklch(0.311338 0.019421 180.372)", // #263431
      messageForeground: "oklch(0.948555 0.008678 264.521)", // #ebeef4
      messageAction: "oklch(0.73051 0.077321 170.649)", // #74b8a1
      messageActionForeground: "oklch(0.21639 0.014399 172.474)", // #131c19
      messageActionHover: "oklch(0.776959 0.072889 170.817)", // #86c6b0
      codeBackground: "oklch(0.200874 0.008119 274.503)", // #15161a
      codeForeground: "oklch(0.948555 0.008678 264.521)", // #ebeef4
      sidebar: "oklch(0.191469 0.00625 271.078)", // #131417
      sidebarForeground: "oklch(0.948555 0.008678 264.521)", // #ebeef4
      sidebarMutedForeground: "oklch(0.704731 0.018773 264.447)", // #9aa0ac
      sidebarControlSurface: "oklch(0.251994 0.009884 268.285)", // #202227
      sidebarRowHover: "oklch(0.251994 0.009884 268.285)", // #202227
      sidebarRowActive: "oklch(0.309418 0.022327 177.61)", // #243430
      sidebarRowSelected: "oklch(0.309418 0.022327 177.61)", // #243430
      sidebarBorder: "oklch(0.264497 0.009761 268.306)", // #23252a
      terminalBackground: "oklch(0.234622 0.008252 264.404)", // #1c1e22
      terminalForeground: "oklch(0.948555 0.008678 264.521)", // #ebeef4
      terminalCursor: "oklch(0.776959 0.072889 170.817)", // #86c6b0
      terminalSelection: "oklch(0.373588 0.023891 179.775)", // #334541
      terminalScrollbar: "oklch(0.391144 0.012079 273.105)", // #43454c
      terminalScrollbarHover: "oklch(0.485999 0.014847 271.101)", // #5c5f68
    },
  },
};
