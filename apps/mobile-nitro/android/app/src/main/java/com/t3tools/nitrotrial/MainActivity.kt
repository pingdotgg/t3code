package com.t3tools.nitrotrial

import android.content.Intent
import android.os.Bundle
import android.view.KeyEvent
import androidx.core.view.WindowCompat
import com.margelo.nitro.app.t3clerk.HybridT3Clerk
import com.margelo.nitro.app.t3platform.HybridT3Platform
import com.margelo.nitro.app.t3uikit.HybridT3UIKit
import com.margelo.nitro.navigation.AndroidNavigationChrome
import com.margelo.nitroui.runtime.NitroActivity
import org.json.JSONObject

class MainActivity : NitroActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    // Preload libghostty-vt.so before NitroUIRuntime loads so Android's linker satisfies its SONAME.
    System.loadLibrary("ghostty-vt")
    HybridT3Platform.startStartupPrefetch(applicationContext)
    super.onCreate(savedInstanceState)
    WindowCompat.setDecorFitsSystemWindows(window, false)
    AndroidNavigationChrome.applyWindowChrome(this)
    if (savedInstanceState == null) {
      forwardIntent(intent)
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    forwardIntent(intent)
  }

  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    if (HybridT3UIKit.handleHardwareKeyEvent(event)) return true
    return super.dispatchKeyEvent(event)
  }

  private fun forwardIntent(intent: Intent?) {
    if (intent == null) return
    if (intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE) {
      HybridT3Platform.handleIncomingShareIntent(this, intent)
      return
    }
    val shortcutHref = intent.getStringExtra(HybridT3Platform.EXTRA_SHORTCUT_HREF)
    if (!shortcutHref.isNullOrBlank()) {
      HybridT3Platform.handleAppShortcut(shortcutHref)
      return
    }
    val url = intent.dataString
    if (url != null) {
      if (
        (url.startsWith("t3nitro://") || url.startsWith("t3nitro-dev://")) &&
        HybridT3Clerk.handleOAuthCallback(url)
      ) {
        return
      }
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
    extractNotificationBody(intent)?.let { bodyJson ->
      HybridT3Platform.handleNotificationResponse(bodyJson)
    }
  }

  private fun extractNotificationBody(intent: Intent): String? {
    val explicit = intent.getStringExtra(HybridT3Platform.EXTRA_NOTIFICATION_BODY)
    if (!explicit.isNullOrBlank()) return explicit
    val extras = intent.extras ?: return null
    val rawBody = extras.getString("body")
    if (!rawBody.isNullOrBlank()) return rawBody
    val envId = extras.getString("environmentId")
    val threadId = extras.getString("threadId")
    val deepLink = extras.getString("deepLink")
    if (envId.isNullOrBlank() && threadId.isNullOrBlank() && deepLink.isNullOrBlank()) return null
    return JSONObject().apply {
      if (!envId.isNullOrBlank()) put("environmentId", envId)
      if (!threadId.isNullOrBlank()) put("threadId", threadId)
      if (!deepLink.isNullOrBlank()) put("deepLink", deepLink)
    }.toString()
  }
}
