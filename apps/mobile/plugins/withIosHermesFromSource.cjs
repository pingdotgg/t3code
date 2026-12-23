const { withPodfile } = require("expo/config-plugins");

// React Native publishes a Hermes that is built for size. patches/react-native builds it for speed,
// with a profile of a cold start (apps/mobile/profiles/hermes-ios.profdata). Only Hermes is
// compiled here; React Native itself stays prebuilt.
const HERMES_FROM_SOURCE = "ENV['RCT_BUILD_HERMES_FROM_SOURCE'] = 'true'\n";

module.exports = function withIosHermesFromSource(config) {
  return withPodfile(config, (nextConfig) => {
    if (!nextConfig.modResults.contents.includes(HERMES_FROM_SOURCE)) {
      nextConfig.modResults.contents = HERMES_FROM_SOURCE + nextConfig.modResults.contents;
    }
    return nextConfig;
  });
};
