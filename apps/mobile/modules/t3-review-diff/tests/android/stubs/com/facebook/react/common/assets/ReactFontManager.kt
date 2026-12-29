package com.facebook.react.common.assets

import android.content.res.AssetManager
import android.graphics.Typeface

// Resolves family names to system typefaces; the isolated JVM harness bundles no font assets.
object ReactFontManager {
  fun getInstance() = this

  fun getTypeface(fontFamilyName: String, style: Int, ignored: AssetManager?): Typeface =
    Typeface.create(fontFamilyName, style)
}
