const fs = require("node:fs");
const path = require("node:path");
const { withDangerousMod } = require("expo/config-plugins");

// Play compiles the methods listed in an APK's baseline profile to native code at install. Without
// it, React Native and Expo startup code runs interpreted until Android's idle-time compile.
// Regenerate the list with scripts/generate-android-baseline-profile.mts.
const PROFILE = path.join(__dirname, "android-baseline-prof.txt");

module.exports = function withAndroidBaselineProfile(config) {
  if (process.env.T3_ANDROID_BASELINE_PROFILE === "0") return config;
  return withDangerousMod(config, [
    "android",
    (nextConfig) => {
      const target = path.join(
        nextConfig.modRequest.platformProjectRoot,
        "app/src/main/baseline-prof.txt",
      );
      fs.copyFileSync(PROFILE, target);
      return nextConfig;
    },
  ]);
};
