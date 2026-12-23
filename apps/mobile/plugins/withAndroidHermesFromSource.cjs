const { withSettingsGradle } = require("expo/config-plugins");

// React Native publishes a Hermes that is built for size. patches/react-native builds it for speed,
// with a profile of a cold start (apps/mobile/profiles/hermes-android.profdata). Only Hermes is compiled
// here; React Native itself stays prebuilt.
const HERMES_FROM_SOURCE = `
includeBuild(expoAutolinking.reactNative) {
  dependencySubstitution {
    substitute(module("com.facebook.react:hermes-android")).using(project(":packages:react-native:ReactAndroid:hermes-engine"))
    substitute(module("com.facebook.hermes:hermes-android")).using(project(":packages:react-native:ReactAndroid:hermes-engine"))
  }
}
`;

module.exports = function withAndroidHermesFromSource(config) {
  return withSettingsGradle(config, (nextConfig) => {
    if (!nextConfig.modResults.contents.includes(HERMES_FROM_SOURCE)) {
      nextConfig.modResults.contents += HERMES_FROM_SOURCE;
    }
    return nextConfig;
  });
};
