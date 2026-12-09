const { withMainActivity } = require("expo/config-plugins");

// Android replays the task's initial deep-link, notification, or shortcut intent when reopening
// from Recents (FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) or recreating the activity after JS already
// consumed it. Drop it before super.onCreate so stale threads do not reopen, while preserving
// unconsumed launch intents across pre-boot activity recreations.
const LAUNCH_INTENT_METHOD = `
  // Drops a replayed deep-link, notification, or shortcut intent when launched from Recents
  // or recreated after JS already consumed it; added by withAndroidFreshLaunchIntent.
  private var launchIntentConsumed = false

  override fun onSaveInstanceState(outState: Bundle) {
    super.onSaveInstanceState(outState)
    val consumed =
      launchIntentConsumed ||
        intent?.getBooleanExtra("io.github.solitudum.k2code.LAUNCH_INTENT_CONSUMED", false) == true
    outState.putBoolean("io.github.solitudum.k2code.STATE_LAUNCH_INTENT_CONSUMED", consumed)
  }

  private fun dropReplayedLaunchIntent(savedInstanceState: Bundle?) {
    val currentIntent = intent ?: return
    val launchedFromHistory =
      (currentIntent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0
    val previouslyConsumed =
      savedInstanceState?.getBoolean("io.github.solitudum.k2code.STATE_LAUNCH_INTENT_CONSUMED", false) == true
    if (!launchedFromHistory && !previouslyConsumed) return
    if (currentIntent.data?.host == "expo-development-client") return
    // Expo must read share payloads before the inbox durably persists and acknowledges them.
    if (
      currentIntent.action == Intent.ACTION_SEND ||
      currentIntent.action == Intent.ACTION_SEND_MULTIPLE
    ) {
      return
    }
    launchIntentConsumed = true
    setIntent(
      Intent(Intent.ACTION_MAIN)
        .addCategory(Intent.CATEGORY_LAUNCHER)
        .putExtra("io.github.solitudum.k2code.LAUNCH_INTENT_CONSUMED", true),
    )
  }
`;

const LAUNCH_INTENT_ON_CREATE_CALL = `
    dropReplayedLaunchIntent(savedInstanceState)`;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function insertAfter(contents, anchor, insertion, description) {
  const index = contents.indexOf(anchor);
  if (index === -1) {
    throw new Error(
      `withAndroidFreshLaunchIntent: could not find ${description} in MainActivity — the Expo template changed; update the plugin anchors.`,
    );
  }
  const end = index + anchor.length;
  return contents.slice(0, end) + insertion + contents.slice(end);
}

function addImport(contents, importLine) {
  if (new RegExp(`^${escapeRegExp(importLine)}$`, "m").test(contents)) {
    return contents;
  }
  return insertAfter(
    contents,
    "import android.os.Bundle",
    `\n${importLine}`,
    "the android.os.Bundle import",
  );
}

function applyAndroidFreshLaunchIntent(contents) {
  let next = addImport(contents, "import android.content.Intent");
  if (!next.includes(LAUNCH_INTENT_METHOD)) {
    if (
      next.includes("private fun dropReplayedLaunchIntent(") ||
      next.includes("withAndroidFreshLaunchIntent")
    ) {
      throw new Error(
        "withAndroidFreshLaunchIntent: MainActivity has an older version of this plugin's code; run expo prebuild with --clean.",
      );
    }
    next = insertAfter(
      next,
      "class MainActivity : ReactActivity() {",
      LAUNCH_INTENT_METHOD,
      "the MainActivity class declaration",
    );
  }

  next = next.replace(
    /override fun onCreate\(savedInstanceState: Bundle\?\) \{[\s\S]*?\n  \}/,
    (onCreate) => onCreate.replace(/\n[ \t]*dropReplayedLaunchIntent\(savedInstanceState\)/g, ""),
  );
  return insertAfter(
    next,
    "override fun onCreate(savedInstanceState: Bundle?) {",
    LAUNCH_INTENT_ON_CREATE_CALL,
    "the onCreate declaration",
  );
}

function withAndroidFreshLaunchIntent(config) {
  return withMainActivity(config, (nextConfig) => {
    if (nextConfig.modResults.language !== "kt") {
      throw new Error("withAndroidFreshLaunchIntent: MainActivity must be Kotlin.");
    }
    nextConfig.modResults.contents = applyAndroidFreshLaunchIntent(nextConfig.modResults.contents);
    return nextConfig;
  });
}

module.exports = withAndroidFreshLaunchIntent;
