const { withSettingsGradle } = require("expo/config-plugins");

const anchor = "expoAutolinking.useExpoModules()";
const exclusion = 'expoAutolinking.exclude = (expoAutolinking.exclude ?: []) + ["expo-observe"]';

function configureObserve(contents, enabled) {
  const clean = contents.replace(exclusion + "\n", "");
  if (enabled) return clean;
  if (clean.split(anchor).length !== 2) {
    throw new Error("withAndroidOptionalObserve: Expo autolinking anchor changed");
  }
  // Android initializes Expo modules before the JS guard can run.
  return clean.replace(anchor, exclusion + "\n" + anchor);
}

module.exports = function withAndroidOptionalObserve(config, { enabled }) {
  return withSettingsGradle(config, (nextConfig) => {
    nextConfig.modResults.contents = configureObserve(nextConfig.modResults.contents, enabled);
    return nextConfig;
  });
};

module.exports.configureObserve = configureObserve;
