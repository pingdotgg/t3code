const { AndroidConfig, withAndroidManifest, withMainActivity } = require("expo/config-plugins");

// app.config.ts keeps orientation: "portrait" for iOS; remove the generated
// Android manifest lock so phones, foldables, and tablets follow system rotation.
module.exports = function withAndroidOrientation(config) {
  config = withAndroidManifest(config, (nextConfig) => {
    const mainActivity = AndroidConfig.Manifest.getMainActivityOrThrow(nextConfig.modResults);
    delete mainActivity.$["android:screenOrientation"];
    return nextConfig;
  });
  return withMainActivity(config, (nextConfig) => {
    if (nextConfig.modResults.contents.includes("applyTabletOrientation")) {
      throw new Error(
        "withAndroidOrientation: MainActivity has an older orientation override; run expo prebuild with --clean.",
      );
    }
    return nextConfig;
  });
};
