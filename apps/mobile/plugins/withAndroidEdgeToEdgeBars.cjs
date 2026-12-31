const themeVariables = require("../generated-uniwind-default-theme-variables.json");
const {
  AndroidConfig,
  withAndroidColors,
  withAndroidColorsNight,
  withAndroidStyles,
  withGradleProperties,
} = require("expo/config-plugins");

const COLORS = {
  light: themeVariables.light["--color-screen"],
  night: themeVariables.dark["--color-screen"],
};

function assignStyleItem(style, name, value) {
  style.item = style.item ?? [];
  const existing = style.item.find((item) => item.$?.name === name);
  if (existing) {
    existing._ = value;
  } else {
    style.item.push({ $: { name }, _: value });
  }
}

// RN's WindowUtil.enableEdgeToEdge() defaults enforceNavigationBarContrast to true unless
// AppTheme opts out, and only turns edge-to-edge on below Android 15 with edgeToEdgeEnabled=true.
// Without both, Android 10-14 and 3-button nav bars paint a light scrim or clip above the bar.
module.exports = function withAndroidEdgeToEdgeBars(config) {
  config = withAndroidColors(config, (nextConfig) => {
    nextConfig.modResults = AndroidConfig.Colors.assignColorValue(nextConfig.modResults, {
      name: "app_window_background",
      value: COLORS.light,
    });
    return nextConfig;
  });

  config = withAndroidColorsNight(config, (nextConfig) => {
    nextConfig.modResults = AndroidConfig.Colors.assignColorValue(nextConfig.modResults, {
      name: "app_window_background",
      value: COLORS.night,
    });
    return nextConfig;
  });

  config = withAndroidStyles(config, (nextConfig) => {
    const appTheme = nextConfig.modResults.resources.style?.find(
      (style) => style.$?.name === "AppTheme",
    );
    if (!appTheme) {
      throw new Error("withAndroidEdgeToEdgeBars: AppTheme is missing from styles.xml.");
    }

    assignStyleItem(appTheme, "android:windowBackground", "@color/app_window_background");
    assignStyleItem(appTheme, "android:navigationBarColor", "@android:color/transparent");
    assignStyleItem(appTheme, "android:enforceNavigationBarContrast", "false");
    assignStyleItem(appTheme, "android:enforceStatusBarContrast", "false");
    return nextConfig;
  });

  return withGradleProperties(config, (nextConfig) => {
    const properties = nextConfig.modResults.filter(
      (item) => !(item.type === "property" && item.key === "edgeToEdgeEnabled"),
    );
    properties.push({
      type: "property",
      key: "edgeToEdgeEnabled",
      value: "true",
    });
    nextConfig.modResults = properties;
    return nextConfig;
  });
};
