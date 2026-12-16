package com.facebook.react.common.assets

import android.content.res.AssetManager
import android.graphics.Typeface

class ReactFontManager {
  @Suppress("UnusedParameter")
  fun getTypeface(family: String, style: Int, assets: AssetManager): Typeface =
    Typeface.create(family, style)

  companion object {
    fun getInstance() = ReactFontManager()
  }
}
