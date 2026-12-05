const { AndroidConfig, withAndroidManifest, withMainActivity } = require("expo/config-plugins");

// FULL_USER respects rotation lock. Read physical display metrics via applicationContext's
// DisplayManager so multi-window bounds and One UI activity density scaling do not flip the lock.
const APPLY_TABLET_ORIENTATION_METHOD = `  private fun applyTabletOrientation() {
    @Suppress("DEPRECATION")
    val displayId =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) display?.displayId
      else windowManager.defaultDisplay?.displayId
    val physicalDisplay =
      (applicationContext ?: this)
        .getSystemService(DisplayManager::class.java)
        ?.getDisplay(displayId ?: Display.DEFAULT_DISPLAY)
    val metrics = DisplayMetrics()
    @Suppress("DEPRECATION")
    physicalDisplay?.getRealMetrics(metrics)
    val minPx = minOf(metrics.widthPixels, metrics.heightPixels)
    val smallestDisplayWidthDp =
      if (minPx > 0 && metrics.density > 0f) minPx / metrics.density
      else resources.configuration.smallestScreenWidthDp.toFloat()
    val targetOrientation =
      if (smallestDisplayWidthDp >= 600f) ActivityInfo.SCREEN_ORIENTATION_FULL_USER
      else ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
    if (requestedOrientation != targetOrientation) requestedOrientation = targetOrientation
  }`;

const REQUIRED_IMPORTS = [
  "import android.content.res.Configuration",
  "import android.content.pm.ActivityInfo",
  "import android.view.Display",
  "import android.util.DisplayMetrics",
  "import android.hardware.display.DisplayManager",
  "import android.os.Build",
];

const APPLY_METHOD_PATTERN = /^  private fun applyTabletOrientation\(\) \{[\s\S]*?\n  \}/m;

const ORIENTATION_METHODS = `
  // Applied in onCreate and re-applied on fold/unfold; added by
  // withAndroidTabletOrientation.
  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    applyTabletOrientation()
  }

${APPLY_TABLET_ORIENTATION_METHOD}
`;

const ORIENTATION_ON_CREATE_CALL = `
    applyTabletOrientation()`;

function insertAfter(contents, anchor, insertion, description) {
  const index = contents.indexOf(anchor);
  if (index === -1) {
    throw new Error(
      `withAndroidTabletOrientation: could not find ${description} in MainActivity — the Expo template changed; update the plugin anchors.`,
    );
  }
  const end = index + anchor.length;
  return contents.slice(0, end) + insertion + contents.slice(end);
}

function addImport(contents, importLine) {
  if (contents.split(/\r?\n/).includes(importLine)) {
    return contents;
  }
  return insertAfter(
    contents,
    "import android.os.Bundle",
    `\n${importLine}`,
    "the android.os.Bundle import",
  );
}

module.exports = function withAndroidTabletOrientation(config) {
  config = withAndroidManifest(config, (nextConfig) => {
    const mainActivity = AndroidConfig.Manifest.getMainActivityOrThrow(nextConfig.modResults);
    delete mainActivity.$["android:screenOrientation"];
    return nextConfig;
  });
  return withMainActivity(config, (nextConfig) => {
    let contents = nextConfig.modResults.contents;
    if (nextConfig.modResults.language !== "kt") {
      throw new Error("withAndroidTabletOrientation: MainActivity must be Kotlin.");
    }
    for (const importLine of REQUIRED_IMPORTS) {
      contents = addImport(contents, importLine);
    }
    if (APPLY_METHOD_PATTERN.test(contents)) {
      contents = contents.replace(APPLY_METHOD_PATTERN, () => APPLY_TABLET_ORIENTATION_METHOD);
    } else if (contents.includes("SCREEN_ORIENTATION_FULL_USER")) {
      throw new Error(
        "withAndroidTabletOrientation: MainActivity has an older version of this plugin's code; run expo prebuild with --clean.",
      );
    } else {
      contents = insertAfter(
        contents,
        "class MainActivity : ReactActivity() {",
        ORIENTATION_METHODS,
        "the MainActivity class declaration",
      );
    }

    // Relocate the call in existing native projects too, before splash setup and React content.
    contents = contents.replace(
      /override fun onCreate\(savedInstanceState: Bundle\?\) \{[\s\S]*?\n  \}/,
      (onCreate) => onCreate.replace(/\n[ \t]*applyTabletOrientation\(\)/g, ""),
    );
    contents = insertAfter(
      contents,
      "override fun onCreate(savedInstanceState: Bundle?) {",
      ORIENTATION_ON_CREATE_CALL,
      "the onCreate declaration",
    );

    nextConfig.modResults.contents = contents;
    return nextConfig;
  });
};
