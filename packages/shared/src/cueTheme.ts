import type { ThemeDefinition } from "./themePalettes.ts";

export const CUE_THEME_ID = "cue";
/** Former separate light and dark picker entries, now part of Cue. */
export const CUE_LIGHT_THEME_ID = "cue-light";
export const CUE_DARK_THEME_ID = "cue-dark";

/**
 * Cue's built-in palette: Calm Paper Linen & Botanical Jade (light) and
 * Deep Velvet Charcoal & Sage Jade (dark). Web and desktop only; omitted from
 * BUILT_IN_THEME_IDS, which mobile renders.
 */
export const CUE_THEME: ThemeDefinition = {
  id: CUE_THEME_ID,
  label: "Cue",
  appearance: "light",
  // No pure #ffffff or #000000; links, statuses and alert borders live in apps/web/src/theme.cue.css.
  colors: {
    canvas: "oklch(0.949776 0.008629 84.573)", // #f1eee8
    chrome: "oklch(0.949776 0.008629 84.573)", // #f1eee8
    toolbar: "oklch(0.949776 0.008629 84.573)", // #f1eee8
    toolbarForeground: "oklch(0.243456 0.012645 160.271)", // #1b221e
    toolbarBorder: "oklch(0.898718 0.014545 84.585)", // #e2ddd3
    toolbarControl: "oklch(0.979553 0.005714 84.566)", // #faf8f4
    toolbarControlForeground: "oklch(0.243456 0.012645 160.271)", // #1b221e
    toolbarControlHover: "oklch(0.905088 0.013296 82.401)", // #e4dfd6
    surface: "oklch(0.979553 0.005714 84.566)", // #faf8f4
    surfaceRaised: "oklch(0.979553 0.005714 84.566)", // #faf8f4
    surfaceOverlay: "oklch(0.979553 0.005714 84.566)", // #faf8f4
    text: "oklch(0.243456 0.012645 160.271)", // #1b221e
    textMuted: "oklch(0.474838 0.01567 159.456)", // #555f59
    border: "oklch(0.898718 0.014545 84.585)", // #e2ddd3
    input: "oklch(0.85625 0.0164 82.791)", // #d5cfc4
    focus: "oklch(0.439573 0.077555 170.288)", // #17604c
    accent: "oklch(0.439573 0.077555 170.288)", // #17604c
    accentForeground: "oklch(0.979553 0.005714 84.566)", // #faf8f4
    secondary: "oklch(0.919777 0.011584 84.58)", // #e8e4dc
    secondaryForeground: "oklch(0.243456 0.012645 160.271)", // #1b221e
    muted: "oklch(0.919777 0.011584 84.58)", // #e8e4dc
    mutedForeground: "oklch(0.474838 0.01567 159.456)", // #555f59
    placeholder: "oklch(0.541697 0.015186 159.576)", // #68726c
    secondaryLabel: "oklch(0.415841 0.017177 161.774)", // #444f49
    iconMuted: "oklch(0.541697 0.015186 159.576)", // #68726c
    error: "oklch(0.472606 0.143384 30.19)", // #9c3225
    errorForeground: "oklch(0.419515 0.123284 30.14)", // #832b20
    errorSurface: "oklch(0.902688 0.024185 40.334)", // #eedad3
    warning: "oklch(0.548896 0.112417 70.534)", // #9a6412
    warningForeground: "oklch(0.435041 0.089375 69.949)", // #70470a
    warningSurface: "oklch(0.910408 0.041306 85.286)", // #eee0c3
    searchMatchBackground: "oklch(0.884044 0.095236 93.272)", // #eed88f
    searchMatchForeground: "oklch(0.243456 0.012645 160.271)", // #1b221e
    searchMatchActiveBackground: "oklch(0.760899 0.133519 78.537)", // #dfa640
    searchMatchActiveForeground: "oklch(0.243456 0.012645 160.271)", // #1b221e
    update: "oklch(0.439573 0.077555 170.288)", // #17604c
    updateForeground: "oklch(0.439573 0.077555 170.288)", // #17604c
    updateSurface: "oklch(0.89303 0.015996 154.443)", // #d4dfd7
    accentSurface: "oklch(0.905088 0.013296 82.401)", // #e4dfd6
    accentSurfaceForeground: "oklch(0.243456 0.012645 160.271)", // #1b221e
    messageSurface: "oklch(0.919926 0.012674 149.24)", // #dfe7e0
    messageForeground: "oklch(0.243456 0.012645 160.271)", // #1b221e
    messageAction: "oklch(0.439573 0.077555 170.288)", // #17604c
    messageActionForeground: "oklch(0.979553 0.005714 84.566)", // #faf8f4
    messageActionHover: "oklch(0.377418 0.067278 169.821)", // #104d3c
    codeBackground: "oklch(0.961805 0.008602 84.573)", // #f5f2ec
    codeForeground: "oklch(0.243456 0.012645 160.271)", // #1b221e
    sidebar: "oklch(0.916739 0.011593 84.58)", // #e7e3db
    sidebarForeground: "oklch(0.243456 0.012645 160.271)", // #1b221e
    sidebarMutedForeground: "oklch(0.437876 0.016974 161.843)", // #4a554f
    sidebarControlSurface: "oklch(0.886483 0.014593 84.585)", // #ded9cf
    sidebarRowHover: "oklch(0.886483 0.014593 84.585)", // #ded9cf
    sidebarRowActive: "oklch(0.872309 0.015311 151.74)", // #ced8d0
    sidebarRowSelected: "oklch(0.872309 0.015311 151.74)", // #ced8d0
    sidebarBorder: "oklch(0.880349 0.014618 84.586)", // #dcd7cd
    terminalBackground: "oklch(0.949776 0.008629 84.573)", // #f1eee8
    terminalForeground: "oklch(0.243456 0.012645 160.271)", // #1b221e
    terminalCursor: "oklch(0.439573 0.077555 170.288)", // #17604c
    terminalSelection: "oklch(0.848773 0.022068 158.51)", // #c2d2c8
    terminalScrollbar: "oklch(0.803857 0.018372 81.322)", // #c5beb2
    terminalScrollbarHover: "oklch(0.688715 0.019063 81.309)", // #a19a8e
  },
  variants: {
    dark: {
      canvas: "oklch(0.22664 0.005983 271.146)", // #1b1c1f
      chrome: "oklch(0.22664 0.005983 271.146)", // #1b1c1f
      toolbar: "oklch(0.22664 0.005983 271.146)", // #1b1c1f
      toolbarForeground: "oklch(0.924842 0.007086 268.545)", // #e4e6eb
      toolbarBorder: "oklch(0.301172 0.009438 268.356)", // #2c2e33
      toolbarControl: "oklch(0.265073 0.007555 274.669)", // #242529
      toolbarControlForeground: "oklch(0.924842 0.007086 268.545)", // #e4e6eb
      toolbarControlHover: "oklch(0.309589 0.011092 271.042)", // #2e3036
      surface: "oklch(0.265073 0.007555 274.669)", // #242529
      surfaceRaised: "oklch(0.281942 0.009237 276.786)", // #28292e
      surfaceOverlay: "oklch(0.305599 0.01113 271.035)", // #2d2f35
      text: "oklch(0.924842 0.007086 268.545)", // #e4e6eb
      textMuted: "oklch(0.714578 0.015574 264.47)", // #9ea3ad
      border: "oklch(0.301172 0.009438 268.356)", // #2c2e33
      input: "oklch(0.360781 0.012335 273.063)", // #3b3d44
      focus: "oklch(0.73051 0.077321 170.649)", // #74b8a1
      accent: "oklch(0.73051 0.077321 170.649)", // #74b8a1
      accentForeground: "oklch(0.220713 0.014347 172.529)", // #141d1a
      secondary: "oklch(0.297154 0.00947 268.351)", // #2b2d32
      secondaryForeground: "oklch(0.924842 0.007086 268.545)", // #e4e6eb
      muted: "oklch(0.297154 0.00947 268.351)", // #2b2d32
      mutedForeground: "oklch(0.714578 0.015574 264.47)", // #9ea3ad
      placeholder: "oklch(0.685661 0.01711 266.226)", // #959aa5
      secondaryLabel: "oklch(0.746732 0.015399 264.475)", // #a8adb7
      iconMuted: "oklch(0.685661 0.01711 266.226)", // #959aa5
      error: "oklch(0.721931 0.106456 29.308)", // #e08b7e
      errorForeground: "oklch(0.78279 0.081905 30.361)", // #e8a599
      errorSurface: "oklch(0.297687 0.027528 26.009)", // #3a2826
      warning: "oklch(0.741968 0.105527 78.067)", // #d0a35a
      warningForeground: "oklch(0.799972 0.09182 81.201)", // #dcb878
      warningSurface: "oklch(0.306794 0.026951 78.476)", // #372e20
      searchMatchBackground: "oklch(0.413989 0.052023 88.594)", // #574a29
      searchMatchForeground: "oklch(0.924842 0.007086 268.545)", // #e4e6eb
      searchMatchActiveBackground: "oklch(0.741968 0.105527 78.067)", // #d0a35a
      searchMatchActiveForeground: "oklch(0.204832 0.006141 271.107)", // #16171a
      update: "oklch(0.73051 0.077321 170.649)", // #74b8a1
      updateForeground: "oklch(0.776959 0.072889 170.817)", // #86c6b0
      updateSurface: "oklch(0.327073 0.019256 180.486)", // #2a3835
      accentSurface: "oklch(0.309589 0.011092 271.042)", // #2e3036
      accentSurfaceForeground: "oklch(0.924842 0.007086 268.545)", // #e4e6eb
      messageSurface: "oklch(0.308172 0.01826 179.348)", // #263330
      messageForeground: "oklch(0.924842 0.007086 268.545)", // #e4e6eb
      messageAction: "oklch(0.73051 0.077321 170.649)", // #74b8a1
      messageActionForeground: "oklch(0.220713 0.014347 172.529)", // #141d1a
      messageActionHover: "oklch(0.776959 0.072889 170.817)", // #86c6b0
      codeBackground: "oklch(0.204832 0.006141 271.107)", // #16171a
      codeForeground: "oklch(0.924842 0.007086 268.545)", // #e4e6eb
      sidebar: "oklch(0.204832 0.006141 271.107)", // #16171a
      sidebarForeground: "oklch(0.924842 0.007086 268.545)", // #e4e6eb
      sidebarMutedForeground: "oklch(0.714578 0.015574 264.47)", // #9ea3ad
      sidebarControlSurface: "oklch(0.257195 0.00946 276.725)", // #222328
      sidebarRowHover: "oklch(0.257195 0.00946 276.725)", // #222328
      sidebarRowActive: "oklch(0.319661 0.018746 174.339)", // #293632
      sidebarRowSelected: "oklch(0.319661 0.018746 174.339)", // #293632
      sidebarBorder: "oklch(0.269639 0.009345 276.757)", // #25262b
      terminalBackground: "oklch(0.22664 0.005983 271.146)", // #1b1c1f
      terminalForeground: "oklch(0.924842 0.007086 268.545)", // #e4e6eb
      terminalCursor: "oklch(0.776959 0.072889 170.817)", // #86c6b0
      terminalSelection: "oklch(0.373588 0.023891 179.775)", // #334541
      terminalScrollbar: "oklch(0.391144 0.012079 273.105)", // #43454c
      terminalScrollbarHover: "oklch(0.485999 0.014847 271.101)", // #5c5f68
    },
  },
};
