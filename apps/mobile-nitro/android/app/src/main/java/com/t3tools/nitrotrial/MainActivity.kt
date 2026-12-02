package com.t3tools.nitrotrial

import android.content.Intent
import android.os.Bundle
import android.view.KeyEvent
import com.margelo.nitro.app.t3platform.HybridT3Platform
import com.margelo.nitro.app.t3uikit.HybridT3UIKit
import com.margelo.nitroui.runtime.NitroActivity

class MainActivity : NitroActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    forwardDeepLink(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    forwardDeepLink(intent)
  }

  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    if (HybridT3UIKit.handleHardwareKeyEvent(event)) return true
    return super.dispatchKeyEvent(event)
  }

  private fun forwardDeepLink(intent: Intent?) {
    val url = intent?.dataString ?: return
    if (
      url.startsWith("t3nitro://") ||
      url.startsWith("t3nitro-dev://") ||
      url.startsWith("t3code://") ||
      url.startsWith("t3code-dev://") ||
      url.startsWith("t3code-preview://") ||
      url.startsWith("https://app.t3.codes")
    ) {
      HybridT3Platform.handleOpenURL(url)
    }
  }
}
