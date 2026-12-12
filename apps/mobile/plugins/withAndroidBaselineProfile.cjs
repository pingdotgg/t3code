const fs = require("node:fs");
const path = require("node:path");
const { withAppBuildGradle, withDangerousMod } = require("expo/config-plugins");

// ProfileInstaller writes the APK's baseline profile on sideloads and non-Play installs.
const PROFILE_INSTALLER_DEPENDENCY =
  'implementation("androidx.profileinstaller:profileinstaller:1.4.1")';

function withBaselineProfileSource(config) {
  return withDangerousMod(config, [
    "android",
    async (config) => {
      const profileDir = path.join(
        config.modRequest.platformProjectRoot,
        "app",
        "src",
        "main",
        "baselineProfiles",
      );
      fs.mkdirSync(profileDir, { recursive: true });
      fs.copyFileSync(
        path.join(__dirname, "android-baseline-prof.txt"),
        path.join(profileDir, "baseline-prof.txt"),
      );
      return config;
    },
  ]);
}

function withProfileInstallerDependency(config) {
  return withAppBuildGradle(config, (nextConfig) => {
    const contents = nextConfig.modResults.contents;
    if (contents.includes("androidx.profileinstaller:profileinstaller")) {
      return nextConfig;
    }

    const anchor = /^dependencies\s*\{/m;
    if (!anchor.test(contents)) {
      throw new Error(
        "withAndroidBaselineProfile: could not find the dependencies block in app/build.gradle — the Expo template changed; update the plugin anchor.",
      );
    }
    nextConfig.modResults.contents = contents.replace(
      anchor,
      (match) => `${match}\n    ${PROFILE_INSTALLER_DEPENDENCY}`,
    );
    return nextConfig;
  });
}

module.exports = function withAndroidBaselineProfile(config) {
  return withBaselineProfileSource(withProfileInstallerDependency(config));
};
