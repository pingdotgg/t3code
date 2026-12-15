/** The desktop Icon Composer project each mobile variant shares, under `assets/`. */
export const MOBILE_ICON_CHANNELS = {
  development: "dev",
  preview: "nightly",
  production: "prod",
} as const;

/** The base fill of each channel's Icon Composer project, behind its layers. */
export const MOBILE_ICON_COLORS = {
  development: "#1438AD",
  preview: "#080E2A",
  production: "#191512",
} as const;

export const MOBILE_ICON_MARK = "./assets/mncode/mark.png";

export const mobileIconPaths = (variant: keyof typeof MOBILE_ICON_CHANNELS) => ({
  /** Relative to apps/mobile, as Expo resolves it; Expo copies the bundle into the iOS project. */
  iosIconComposer: `../../assets/${MOBILE_ICON_CHANNELS[variant]}/app-icon.icon`,
  flat: `./assets/mncode/${variant}.png`,
  adaptiveForeground: `./assets/mncode/${variant}-foreground.png`,
  adaptiveBackground: `./assets/mncode/${variant}-background.png`,
});
