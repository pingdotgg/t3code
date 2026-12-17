plugins {
  id("com.android.application") version "8.13.2" apply false
  id("com.android.library") version "8.13.2" apply false
  id("org.jetbrains.kotlin.android") version "2.2.0" apply false
  // For T3Clerk's clerk-android UI; Compose's compiler plugin must match the Kotlin version.
  id("org.jetbrains.kotlin.plugin.compose") version "2.2.0" apply false
  id("com.google.gms.google-services") version "4.4.2" apply false
}

// T3Clerk's clerk-android and its kotlinx-serialization are built with a newer Kotlin than this
// project's, and reach every module's classpath; apps/mobile reads their metadata the same way.
subprojects {
  tasks.withType<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>().configureEach {
    compilerOptions.freeCompilerArgs.add("-Xskip-metadata-version-check")
  }
}
