const { withMainApplication } = require("expo/config-plugins");

const PACKAGE_LIST = "PackageList(this).packages.apply {";

// React Native uses the first package that offers a view, so this one goes before its own.
module.exports = function withAndroidScrollView(config) {
  return withMainApplication(config, (config) => {
    if (!config.modResults.contents.includes(PACKAGE_LIST)) {
      throw new Error("withAndroidScrollView: the package list is missing from MainApplication.");
    }
    config.modResults.contents = config.modResults.contents.replace(
      PACKAGE_LIST,
      `${PACKAGE_LIST}\n          add(0, expo.modules.t3nativecontrols.T3ScrollViewPackage())`,
    );
    return config;
  });
};
