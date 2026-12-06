const { withAndroidManifest } = require("expo/config-plugins");

// Google Play treats hardware implied by a permission (CAMERA, RECORD_AUDIO, the Wi-Fi permissions
// from libraries) as required unless <uses-feature> says otherwise, hiding the app on devices without it.
const OPTIONAL_FEATURES = [
  "android.hardware.camera",
  "android.hardware.camera.autofocus",
  "android.hardware.microphone",
  "android.hardware.wifi",
];

module.exports = function withAndroidOptionalHardwareFeatures(config) {
  return withAndroidManifest(config, (nextConfig) => {
    const manifest = nextConfig.modResults.manifest;
    const features = (manifest["uses-feature"] ??= []);
    for (const name of OPTIONAL_FEATURES) {
      const existing = features.find((feature) => feature.$?.["android:name"] === name);
      if (existing) {
        existing.$["android:required"] = "false";
      } else {
        features.push({ $: { "android:name": name, "android:required": "false" } });
      }
    }
    return nextConfig;
  });
};
