const {
  withAndroidManifest,
  withAppBuildGradle,
  withGradleProperties,
  withMainApplication,
} = require("expo/config-plugins");

// expo-widgets (Glance) and expo-observe pull in WorkManager, whose androidx.startup initializer
// runs before Application.onCreate on every launch. Neither needs it then, so WorkManager
// initializes on first use through the Configuration.Provider added to MainApplication.
const WORK_MANAGER_INITIALIZER = "androidx.work.WorkManagerInitializer";
const STARTUP_PROVIDER = "androidx.startup.InitializationProvider";
const FIREBASE_INIT_PROVIDER = "com.google.firebase.provider.FirebaseInitProvider";

// MainApplication implements WorkManager's Configuration.Provider, so the app must ship WorkManager
// itself. Matches the version expo-widgets pins; Gradle still picks a newer one if a library asks.
const WORK_MANAGER_DEPENDENCY = 'implementation("androidx.work:work-runtime:2.10.5")';

const WORK_MANAGER_CONFIGURATION = `
  override val workManagerConfiguration: androidx.work.Configuration
    get() = androidx.work.Configuration.Builder().build()`;

// Loads libraries the first screen needs while Hermes loads the bundle, instead of on the JS
// thread when their modules first initialize.
const NATIVE_LIBRARY_PRELOAD = `
    Thread({
      for (library in listOf("expo-sqlite", "gesturehandler", "reanimated", "rnscreens")) {
        runCatching { com.facebook.soloader.SoLoader.loadLibrary(library) }
      }
    }, "T3SoPreload").apply {
      isDaemon = true
      start()
    }`;

function insertAfter(contents, anchor, insertion, description) {
  const index = contents.indexOf(anchor);
  if (index === -1) {
    throw new Error(
      `withAndroidStartupOptimizations: could not find ${description} in MainApplication — the Expo template changed; update the plugin anchors.`,
    );
  }
  const end = index + anchor.length;
  return contents.slice(0, end) + insertion + contents.slice(end);
}

function applyMainApplication(contents) {
  if (contents.includes("T3SoPreload")) {
    return contents;
  }
  let next = contents.replace(
    "class MainApplication : Application(), ReactApplication {",
    "class MainApplication : Application(), ReactApplication, androidx.work.Configuration.Provider {",
  );
  if (next === contents) {
    throw new Error(
      "withAndroidStartupOptimizations: could not find the MainApplication class declaration — the Expo template changed; update the plugin anchors.",
    );
  }
  next = insertAfter(
    next,
    "class MainApplication : Application(), ReactApplication, androidx.work.Configuration.Provider {",
    WORK_MANAGER_CONFIGURATION,
    "the class declaration",
  );
  return insertAfter(
    next,
    "loadReactNative(this)",
    NATIVE_LIBRARY_PRELOAD,
    "loadReactNative(this)",
  );
}

function removeComponent(application, kind, name) {
  application[kind] ??= [];
  if (application[kind].some((item) => item.$?.["android:name"] === name)) {
    return;
  }
  application[kind].push({ $: { "android:name": name, "tools:node": "remove" } });
}

function withStartupManifest(config) {
  const hasGoogleServices = Boolean(config.android?.googleServicesFile);
  return withAndroidManifest(config, (nextConfig) => {
    const manifest = nextConfig.modResults.manifest;
    manifest.$["xmlns:tools"] ??= "http://schemas.android.com/tools";
    const application = manifest.application?.[0];
    if (application == null) {
      throw new Error("withAndroidStartupOptimizations: AndroidManifest.xml has no application.");
    }

    application.provider ??= [];
    let startupProvider = application.provider.find(
      (provider) => provider.$?.["android:name"] === STARTUP_PROVIDER,
    );
    if (startupProvider == null) {
      startupProvider = {
        $: {
          "android:name": STARTUP_PROVIDER,
          "android:authorities": "${applicationId}.androidx-startup",
          "android:exported": "false",
          "tools:node": "merge",
        },
      };
      application.provider.push(startupProvider);
    }
    startupProvider["meta-data"] ??= [];
    if (
      !startupProvider["meta-data"].some(
        (item) => item.$?.["android:name"] === WORK_MANAGER_INITIALIZER,
      )
    ) {
      startupProvider["meta-data"].push({
        $: {
          "android:name": WORK_MANAGER_INITIALIZER,
          "android:value": "androidx.startup",
          "tools:node": "remove",
        },
      });
    }

    // Without google-services.json, Firebase cannot initialize, so its provider only costs launch
    // time. Builds that ship push notifications keep it.
    if (!hasGoogleServices) {
      removeComponent(application, "provider", FIREBASE_INIT_PROVIDER);
    }

    return nextConfig;
  });
}

function withWorkManagerDependency(config) {
  return withAppBuildGradle(config, (nextConfig) => {
    const contents = nextConfig.modResults.contents;
    if (contents.includes(WORK_MANAGER_DEPENDENCY)) {
      return nextConfig;
    }
    const anchor = "\ndependencies {";
    const index = contents.indexOf(anchor);
    if (index === -1) {
      throw new Error(
        "withAndroidStartupOptimizations: could not find the dependencies block in app/build.gradle.",
      );
    }
    const end = index + anchor.length;
    nextConfig.modResults.contents = `${contents.slice(0, end)}\n    ${WORK_MANAGER_DEPENDENCY}${contents.slice(end)}`;
    return nextConfig;
  });
}

function withStartupGradleProperties(config) {
  return withGradleProperties(config, (nextConfig) => {
    // The app scans barcodes only; this keeps ML Kit's document scanner out of the APK.
    const key = "expo.camera.document-scanner-enabled";
    nextConfig.modResults = nextConfig.modResults.filter(
      (item) => !(item.type === "property" && item.key === key),
    );
    nextConfig.modResults.push({ type: "property", key, value: "false" });
    return nextConfig;
  });
}

module.exports = function withAndroidStartupOptimizations(config) {
  config = withStartupManifest(config);
  config = withStartupGradleProperties(config);
  config = withWorkManagerDependency(config);
  return withMainApplication(config, (nextConfig) => {
    if (nextConfig.modResults.language !== "kt") {
      throw new Error("withAndroidStartupOptimizations: MainApplication must be Kotlin.");
    }
    nextConfig.modResults.contents = applyMainApplication(nextConfig.modResults.contents);
    return nextConfig;
  });
};
