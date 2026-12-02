package com.t3tools.nitrotrial

import android.content.Intent
import android.os.Bundle
import com.margelo.nitro.app.t3platform.HybridT3Platform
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

  private fun forwardDeepLink(intent: Intent?) {
    val url = intent?.dataString ?: return
    if (url.startsWith("t3nitro://") || url.startsWith("t3nitro-dev://")) {
      HybridT3Platform.handleOpenURL(url)
    }
  }
}
