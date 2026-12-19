const { AndroidConfig, withAndroidManifest } = require("expo/config-plugins");

module.exports = function withAndroidLayoutDirection(config) {
  return withAndroidManifest(config, (nextConfig) => {
    // All mobile UI locales are LTR. Expo's default lets the device locale mirror the app before JS loads.
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(nextConfig.modResults);
    application.$["android:supportsRtl"] = "false";
    return nextConfig;
  });
};
