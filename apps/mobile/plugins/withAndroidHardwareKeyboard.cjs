const { AndroidConfig, withAndroidManifest } = require("expo/config-plugins");

module.exports = function withAndroidHardwareKeyboard(config) {
  return withAndroidManifest(config, (nextConfig) => {
    const mainActivity = AndroidConfig.Manifest.getMainActivityOrThrow(nextConfig.modResults);
    const changes = new Set(mainActivity.$["android:configChanges"]?.split("|"));
    // Android can also report a keyboard's arrow keys as a D-pad, changing navigation on disconnect.
    changes.add("keyboard");
    changes.add("keyboardHidden");
    changes.add("navigation");
    mainActivity.$["android:configChanges"] = [...changes].join("|");
    return nextConfig;
  });
};
