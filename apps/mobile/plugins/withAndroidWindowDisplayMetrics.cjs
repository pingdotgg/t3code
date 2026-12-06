const { withMainActivity } = require("expo/config-plugins");

// React Native converts touches and measures text at the display's density, which can differ
// from the activity's: external displays, and One UI split screen (321 vs 420 dpi on a Galaxy
// Z Fold). Expo's root constructor and ReactHost configuration changes reset it, so rebind
// after both with the activity's density, which layout uses.
const DISPLAY_METRICS_METHODS = `
  // Expo constructs the root view after onCreate; its constructor resets metrics.
  override fun setContentView(view: View?) {
    super.setContentView(view)
    bindWindowDisplayMetrics()
    // After a rotation, ReactRootView's global layout listener resets metrics to the
    // display's. Pre-draw runs after every global layout listener in that traversal.
    window.decorView.viewTreeObserver.addOnPreDrawListener {
      if (DisplayMetricsHolder.getScreenDisplayMetrics().densityDpi != resources.displayMetrics.densityDpi) {
        bindWindowDisplayMetrics()
      }
      true
    }
  }

  private fun bindWindowDisplayMetrics() {
    DisplayMetricsHolder.initDisplayMetrics(this)
    val activityMetrics = resources.displayMetrics
    // Fabric measures text off the main thread; publish the corrected metrics whole.
    DisplayMetricsHolder.setScreenDisplayMetrics(
      DisplayMetrics().apply {
        setTo(DisplayMetricsHolder.getScreenDisplayMetrics())
        density = activityMetrics.density
        densityDpi = activityMetrics.densityDpi
      },
    )
  }
`;

function insertAfter(contents, anchor, insertion, description) {
  const index = contents.indexOf(anchor);
  if (index === -1) {
    throw new Error(
      `withAndroidWindowDisplayMetrics: could not find ${description} in MainActivity — the Expo template changed; update the plugin anchors.`,
    );
  }
  const end = index + anchor.length;
  return contents.slice(0, end) + insertion + contents.slice(end);
}

function addImport(contents, importLine) {
  if (contents.includes(importLine)) {
    return contents;
  }
  return insertAfter(
    contents,
    "import android.os.Bundle",
    `\n${importLine}`,
    "the android.os.Bundle import",
  );
}

module.exports = function withAndroidWindowDisplayMetrics(config) {
  return withMainActivity(config, (nextConfig) => {
    let contents = nextConfig.modResults.contents;
    if (nextConfig.modResults.language !== "kt") {
      throw new Error("withAndroidWindowDisplayMetrics: MainActivity must be Kotlin.");
    }
    if (contents.includes("bindWindowDisplayMetrics()")) {
      return nextConfig;
    }
    if (contents.includes("DisplayMetricsHolder.initDisplayMetrics(this)")) {
      throw new Error(
        "withAndroidWindowDisplayMetrics: MainActivity has an older version of this plugin's code; run expo prebuild with --clean.",
      );
    }

    contents = addImport(contents, "import android.util.DisplayMetrics");
    contents = addImport(contents, "import android.view.View");
    contents = addImport(contents, "import com.facebook.react.uimanager.DisplayMetricsHolder");
    contents = insertAfter(
      contents,
      "class MainActivity : ReactActivity() {",
      DISPLAY_METRICS_METHODS,
      "the MainActivity class declaration",
    );
    // Extend an existing onConfigurationChanged override, after ReactHost resets metrics.
    const overrideStart = contents.indexOf(
      "override fun onConfigurationChanged(newConfig: Configuration) {",
    );
    if (overrideStart !== -1) {
      contents =
        contents.slice(0, overrideStart) +
        insertAfter(
          contents.slice(overrideStart),
          "super.onConfigurationChanged(newConfig)",
          "\n    bindWindowDisplayMetrics()",
          "the super call in the onConfigurationChanged override",
        );
    } else {
      contents = addImport(contents, "import android.content.res.Configuration");
      contents = insertAfter(
        contents,
        "class MainActivity : ReactActivity() {",
        `
  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    bindWindowDisplayMetrics()
  }
`,
        "the MainActivity class declaration",
      );
    }

    nextConfig.modResults.contents = contents;
    return nextConfig;
  });
};
