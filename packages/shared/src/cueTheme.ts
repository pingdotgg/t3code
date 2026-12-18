import type { ThemeDefinition } from "./themePalettes.ts";

export const CUE_THEME_ID = "cue";
/** Former separate light and dark picker entries, now part of Cue. */
export const CUE_LIGHT_THEME_ID = "cue-light";
export const CUE_DARK_THEME_ID = "cue-dark";

/**
 * Cue's built-in palette: Warm Linen & Botanical Jade (light) and
 * Anti-Halation Charcoal & Sage Jade (dark). Web and desktop only; omitted from
 * BUILT_IN_THEME_IDS, which mobile renders.
 */
export const CUE_THEME: ThemeDefinition = {
  id: CUE_THEME_ID,
  label: "Cue",
  appearance: "light",
  // No pure #ffffff or #000000; links, statuses and alert borders live in apps/web/src/theme.cue.css.
  colors: {
    canvas: "oklch(0.934927 0.011537 84.579)", // #ede9e1
    chrome: "oklch(0.934927 0.011537 84.579)", // #ede9e1
    toolbar: "oklch(0.934927 0.011537 84.579)", // #ede9e1
    toolbarForeground: "oklch(0.276689 0.012284 160.471)", // #232a26
    toolbarBorder: "oklch(0.877816 0.016302 82.791)", // #dcd6cb
    toolbarControl: "oklch(0.970803 0.008582 84.573)", // #f8f5ef
    toolbarControlForeground: "oklch(0.276689 0.012284 160.471)", // #232a26
    toolbarControlHover: "oklch(0.889545 0.014581 84.585)", // #dfdad0
    surface: "oklch(0.970803 0.008582 84.573)", // #f8f5ef
    surfaceRaised: "oklch(0.970803 0.008582 84.573)", // #f8f5ef
    surfaceOverlay: "oklch(0.970803 0.008582 84.573)", // #f8f5ef
    text: "oklch(0.276689 0.012284 160.471)", // #232a26
    textMuted: "oklch(0.485543 0.015587 159.478)", // #58625c
    border: "oklch(0.877816 0.016302 82.791)", // #dcd6cb
    input: "oklch(0.840762 0.016473 82.791)", // #d0cabf
    focus: "oklch(0.439573 0.077555 170.288)", // #17604c
    accent: "oklch(0.439573 0.077555 170.288)", // #17604c
    accentForeground: "oklch(0.970803 0.008582 84.573)", // #f8f5ef
    secondary: "oklch(0.904025 0.01414 88.69)", // #e3dfd5
    secondaryForeground: "oklch(0.276689 0.012284 160.471)", // #232a26
    muted: "oklch(0.904025 0.01414 88.69)", // #e3dfd5
    mutedForeground: "oklch(0.485543 0.015587 159.478)", // #58625c
    placeholder: "oklch(0.541697 0.015186 159.576)", // #68726c
    secondaryLabel: "oklch(0.437876 0.016974 161.843)", // #4a554f
    iconMuted: "oklch(0.541697 0.015186 159.576)", // #68726c
    error: "oklch(0.472606 0.143384 30.19)", // #9c3225
    errorForeground: "oklch(0.419515 0.123284 30.14)", // #832b20
    errorSurface: "oklch(0.902688 0.024185 40.334)", // #eedad3
    warning: "oklch(0.548896 0.112417 70.534)", // #9a6412
    warningForeground: "oklch(0.435041 0.089375 69.949)", // #70470a
    warningSurface: "oklch(0.910408 0.041306 85.286)", // #eee0c3
    searchMatchBackground: "oklch(0.884044 0.095236 93.272)", // #eed88f
    searchMatchForeground: "oklch(0.276689 0.012284 160.471)", // #232a26
    searchMatchActiveBackground: "oklch(0.760899 0.133519 78.537)", // #dfa640
    searchMatchActiveForeground: "oklch(0.276689 0.012284 160.471)", // #232a26
    update: "oklch(0.439573 0.077555 170.288)", // #17604c
    updateForeground: "oklch(0.439573 0.077555 170.288)", // #17604c
    updateSurface: "oklch(0.89303 0.015996 154.443)", // #d4dfd7
    accentSurface: "oklch(0.889545 0.014581 84.585)", // #dfdad0
    accentSurfaceForeground: "oklch(0.276689 0.012284 160.471)", // #232a26
    messageSurface: "oklch(0.899091 0.013124 141.808)", // #d9e0d8
    messageForeground: "oklch(0.276689 0.012284 160.471)", // #232a26
    messageAction: "oklch(0.439573 0.077555 170.288)", // #17604c
    messageActionForeground: "oklch(0.970803 0.008582 84.573)", // #f8f5ef
    messageActionHover: "oklch(0.377418 0.067278 169.821)", // #104d3c
    codeBackground: "oklch(0.961805 0.008602 84.573)", // #f5f2ec
    codeForeground: "oklch(0.276689 0.012284 160.471)", // #232a26
    sidebar: "oklch(0.895663 0.014557 84.585)", // #e1dcd2
    sidebarForeground: "oklch(0.276689 0.012284 160.471)", // #232a26
    sidebarMutedForeground: "oklch(0.437876 0.016974 161.843)", // #4a554f
    sidebarControlSurface: "oklch(0.867781 0.015921 86.432)", // #d8d3c8
    sidebarRowHover: "oklch(0.867781 0.015921 86.432)", // #d8d3c8
    sidebarRowActive: "oklch(0.846578 0.017157 151.061)", // #c5d0c7
    sidebarRowSelected: "oklch(0.846578 0.017157 151.061)", // #c5d0c7
    sidebarBorder: "oklch(0.828052 0.01778 84.591)", // #ccc6ba
    terminalBackground: "oklch(0.934927 0.011537 84.579)", // #ede9e1
    terminalForeground: "oklch(0.276689 0.012284 160.471)", // #232a26
    terminalCursor: "oklch(0.439573 0.077555 170.288)", // #17604c
    terminalSelection: "oklch(0.848773 0.022068 158.51)", // #c2d2c8
    terminalScrollbar: "oklch(0.803857 0.018372 81.322)", // #c5beb2
    terminalScrollbarHover: "oklch(0.688715 0.019063 81.309)", // #a19a8e
  },
  variants: {
    dark: {
      canvas: "oklch(0.251719 0.004038 264.495)", // #212224
      chrome: "oklch(0.251719 0.004038 264.495)", // #212224
      toolbar: "oklch(0.251719 0.004038 264.495)", // #212224
      toolbarForeground: "oklch(0.888273 0.007159 268.542)", // #d8dadf
      toolbarBorder: "oklch(0.30974 0.007258 274.737)", // #2f3034
      toolbarControl: "oklch(0.289239 0.005619 271.22)", // #2a2b2e
      toolbarControlForeground: "oklch(0.888273 0.007159 268.542)", // #d8dadf
      toolbarControlHover: "oklch(0.31809 0.008954 276.856)", // #313237
      surface: "oklch(0.289239 0.005619 271.22)", // #2a2b2e
      surfaceRaised: "oklch(0.301744 0.007307 274.727)", // #2d2e32
      surfaceOverlay: "oklch(0.321638 0.007188 274.751)", // #323337
      text: "oklch(0.888273 0.007159 268.542)", // #d8dadf
      textMuted: "oklch(0.72763 0.012389 264.491)", // #a3a7af
      border: "oklch(0.30974 0.007258 274.737)", // #2f3034
      input: "oklch(0.398642 0.01202 273.114)", // #45474e
      focus: "oklch(0.73051 0.077321 170.649)", // #74b8a1
      accent: "oklch(0.73051 0.077321 170.649)", // #74b8a1
      accentForeground: "oklch(0.236951 0.015394 174.605)", // #17211e
      secondary: "oklch(0.313718 0.007234 274.742)", // #303135
      secondaryForeground: "oklch(0.888273 0.007159 268.542)", // #d8dadf
      muted: "oklch(0.313718 0.007234 274.742)", // #303135
      mutedForeground: "oklch(0.72763 0.012389 264.491)", // #a3a7af
      placeholder: "oklch(0.67926 0.013981 266.655)", // #9498a1
      secondaryLabel: "oklch(0.72763 0.012389 264.491)", // #a3a7af
      iconMuted: "oklch(0.67926 0.013981 266.655)", // #9498a1
      error: "oklch(0.721931 0.106456 29.308)", // #e08b7e
      errorForeground: "oklch(0.78279 0.081905 30.361)", // #e8a599
      errorSurface: "oklch(0.297687 0.027528 26.009)", // #3a2826
      warning: "oklch(0.741968 0.105527 78.067)", // #d0a35a
      warningForeground: "oklch(0.799972 0.09182 81.201)", // #dcb878
      warningSurface: "oklch(0.306794 0.026951 78.476)", // #372e20
      searchMatchBackground: "oklch(0.413989 0.052023 88.594)", // #574a29
      searchMatchForeground: "oklch(0.888273 0.007159 268.542)", // #d8dadf
      searchMatchActiveBackground: "oklch(0.741968 0.105527 78.067)", // #d0a35a
      searchMatchActiveForeground: "oklch(0.227713 0.005742 285.935)", // #1c1c1f
      update: "oklch(0.73051 0.077321 170.649)", // #74b8a1
      updateForeground: "oklch(0.776959 0.072889 170.817)", // #86c6b0
      updateSurface: "oklch(0.327073 0.019256 180.486)", // #2a3835
      accentSurface: "oklch(0.31809 0.008954 276.856)", // #313237
      accentSurfaceForeground: "oklch(0.888273 0.007159 268.542)", // #d8dadf
      messageSurface: "oklch(0.322045 0.015201 183.102)", // #2b3634
      messageForeground: "oklch(0.888273 0.007159 268.542)", // #d8dadf
      messageAction: "oklch(0.73051 0.077321 170.649)", // #74b8a1
      messageActionForeground: "oklch(0.236951 0.015394 174.605)", // #17211e
      messageActionHover: "oklch(0.776959 0.072889 170.817)", // #86c6b0
      codeBackground: "oklch(0.227713 0.005742 285.935)", // #1c1c1f
      codeForeground: "oklch(0.888273 0.007159 268.542)", // #d8dadf
      sidebar: "oklch(0.227713 0.005742 285.935)", // #1c1c1f
      sidebarForeground: "oklch(0.888273 0.007159 268.542)", // #d8dadf
      sidebarMutedForeground: "oklch(0.72763 0.012389 264.491)", // #a3a7af
      sidebarControlSurface: "oklch(0.277012 0.005682 271.209)", // #27282b
      sidebarRowHover: "oklch(0.277012 0.005682 271.209)", // #27282b
      sidebarRowActive: "oklch(0.337324 0.015565 176.992)", // #2f3a37
      sidebarRowSelected: "oklch(0.337324 0.015565 176.992)", // #2f3a37
      sidebarBorder: "oklch(0.293695 0.007358 274.715)", // #2b2c30
      terminalBackground: "oklch(0.251719 0.004038 264.495)", // #212224
      terminalForeground: "oklch(0.888273 0.007159 268.542)", // #d8dadf
      terminalCursor: "oklch(0.776959 0.072889 170.817)", // #86c6b0
      terminalSelection: "oklch(0.373588 0.023891 179.775)", // #334541
      terminalScrollbar: "oklch(0.391144 0.012079 273.105)", // #43454c
      terminalScrollbarHover: "oklch(0.485999 0.014847 271.101)", // #5c5f68
    },
  },
};
