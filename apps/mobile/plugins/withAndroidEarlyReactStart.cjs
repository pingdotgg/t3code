const { withMainActivity } = require("expo/config-plugins");

// Loads the bundle while the main thread sets up the window. The activity does this, not the
// application (https://github.com/react/react-native/pull/60061), because notifications and widgets
// also start the process. The dev client picks its own bundle, so debug builds keep the usual order.
const EARLY_START = `
    if (!BuildConfig.DEBUG) {
      (application as ReactApplication).reactHost?.start()
    }`;

module.exports = function withAndroidEarlyReactStart(config) {
  return withMainActivity(config, (nextConfig) => {
    const { contents, language } = nextConfig.modResults;
    if (language !== "kt") {
      throw new Error("withAndroidEarlyReactStart: MainActivity must be Kotlin.");
    }
    if (contents.includes(EARLY_START)) {
      return nextConfig;
    }
    const onCreate = "override fun onCreate(savedInstanceState: Bundle?) {";
    const reactImport = "import com.facebook.react.ReactActivity\n";
    if (!contents.includes(onCreate) || !contents.includes(reactImport)) {
      throw new Error(
        "withAndroidEarlyReactStart: could not find onCreate in MainActivity — the Expo template changed; update the plugin anchors.",
      );
    }
    nextConfig.modResults.contents = contents
      .replace(reactImport, `${reactImport}import com.facebook.react.ReactApplication\n`)
      .replace(onCreate, `${onCreate}${EARLY_START}`);
    return nextConfig;
  });
};
