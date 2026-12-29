plugins {
  id("com.android.application")
  id("org.jetbrains.kotlin.android")
  id("com.margelo.nitroui")
}

// CI writes the Firebase config for published builds; without it, push stays off.
if (file("google-services.json").exists()) {
  apply(plugin = "com.google.gms.google-services")
}

android {
  namespace = "com.t3tools.nitrotrial"
  compileSdk = 36
  // The iroh JVM jar also contains desktop binaries. Only package Android's AAR libraries.
  packaging.resources.excludes += setOf(
    "darwin-aarch64/libiroh_ffi.dylib",
    "linux-aarch64/libiroh_ffi.so",
    "linux-x86-64/libiroh_ffi.so",
    "win32-x86-64/iroh_ffi.dll",
  )
  ndkVersion = "29.0.14206865"
  defaultConfig {
    applicationId = "com.t3tools.nitrotrial"
    minSdk = 26
    targetSdk = 36
    versionCode = providers.gradleProperty("nitroVersionCode").orNull?.toInt() ?: 1
    versionName = providers.gradleProperty("nitroVersionName").orNull ?: "1.0"
  }
  sourceSets["main"].jniLibs.srcDir("../../../mobile/modules/t3-terminal/android/src/main/jniLibs")
  signingConfigs {
    getByName("debug") {
      storeFile = file("debug.keystore")
      storePassword = "android"
      keyAlias = "androiddebugkey"
      keyPassword = "android"
    }
    // Published builds sign with the release key from CI; local builds keep the debug key.
    System.getenv("NITRO_ANDROID_KEYSTORE_PATH")?.let { path ->
      create("release") {
        storeFile = file(path)
        storePassword = System.getenv("NITRO_ANDROID_KEYSTORE_PASSWORD")
        keyAlias = System.getenv("NITRO_ANDROID_KEY_ALIAS")
        keyPassword = System.getenv("NITRO_ANDROID_KEY_PASSWORD")
      }
    }
  }
  buildTypes {
    getByName("debug") {
      signingConfig = signingConfigs.getByName("debug")
    }
    getByName("release") {
      signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
    }
  }
}

dependencies {
  val runtime = project(":runtime")
  implementation(runtime)
}
