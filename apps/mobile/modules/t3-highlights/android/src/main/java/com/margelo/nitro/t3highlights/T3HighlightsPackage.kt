package com.margelo.nitro.t3highlights

import com.facebook.react.BaseReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.module.model.ReactModuleInfo
import com.facebook.react.module.model.ReactModuleInfoProvider

// Loading libt3highlights registers T3Highlights with Nitro. JS loads it through
// T3HighlightsNativeLoader on first use instead of when autolinking builds this package at launch.
class T3HighlightsPackage : BaseReactPackage() {
  override fun getModule(name: String, reactContext: ReactApplicationContext): NativeModule? =
    if (name == T3HighlightsNativeLoader.NAME) T3HighlightsNativeLoader(reactContext) else null

  override fun getReactModuleInfoProvider() = ReactModuleInfoProvider {
    mapOf(
      T3HighlightsNativeLoader.NAME to
        ReactModuleInfo(
          T3HighlightsNativeLoader.NAME,
          T3HighlightsNativeLoader::class.java.name,
          canOverrideExistingModule = false,
          needsEagerInit = false,
          isCxxModule = false,
          isTurboModule = false,
        ),
    )
  }
}

internal class T3HighlightsNativeLoader(reactContext: ReactApplicationContext) :
  ReactContextBaseJavaModule(reactContext) {
  override fun getName() = NAME

  @ReactMethod(isBlockingSynchronousMethod = true)
  fun ensureLoaded(): Boolean {
    synchronized(T3HighlightsNativeLoader::class.java) { t3highlightsOnLoad.initializeNative() }
    return true
  }

  companion object {
    const val NAME = "T3HighlightsNativeLoader"
  }
}
