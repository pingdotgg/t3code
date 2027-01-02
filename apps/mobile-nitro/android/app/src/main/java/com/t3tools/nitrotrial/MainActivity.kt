package com.t3tools.nitrotrial

import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.KeyEvent
import android.view.View
import androidx.core.view.WindowCompat
import com.margelo.nitro.app.t3platform.HybridT3Platform
import com.margelo.nitro.app.t3uikit.HybridT3UIKit
import com.margelo.nitro.navigation.AndroidNavigationChrome
import com.margelo.nitroui.runtime.NitroActivity
import org.json.JSONObject

class MainActivity : NitroActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    // Preload libghostty-vt.so before NitroUIRuntime loads so Android's linker satisfies its SONAME.
    System.loadLibrary("ghostty-vt")
    latest = this
    HybridT3Platform.startStartupPrefetch(applicationContext)
    val launchedFromHistory = isLaunchedFromHistory(intent)
    if (savedInstanceState != null || launchedFromHistory) {
      clearNavigationIntent()
    }
    super.onCreate(savedInstanceState)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
      // Tab and back swaps toggle large subtrees GONE/VISIBLE; skip AiAi ContentCapture walks on traversal.
      window.decorView.importantForContentCapture =
        View.IMPORTANT_FOR_CONTENT_CAPTURE_NO_EXCLUDE_DESCENDANTS
    }
    WindowCompat.setDecorFitsSystemWindows(window, false)
    AndroidNavigationChrome.applyWindowChrome(this)
    if (savedInstanceState == null && !launchedFromHistory) {
      forwardIntent(intent)
    }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    if (isLaunchedFromHistory(intent)) {
      clearNavigationIntent()
      return
    }
    forwardIntent(intent)
  }

  override fun onPause() {
    super.onPause()
    // The next Activity can start before Android destroys the one that Back finished.
    if (isFinishing) HybridT3Platform.clearAppEventListeners()
  }

  override fun onDestroy() {
    super.onDestroy()
    if (latest !== this) return
    latest = null
    // This ends the JS runtime, but the process can live on.
    if (!isChangingConfigurations) HybridT3Platform.clearAppEventListeners()
  }

  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    if (HybridT3UIKit.handleHardwareKeyEvent(event)) return true
    return super.dispatchKeyEvent(event)
  }

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    if (!hasFocus) HybridT3UIKit.releaseJumpModifier()
  }

  private fun isLaunchedFromHistory(intent: Intent?): Boolean =
    intent != null && (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0

  private fun clearNavigationIntent() {
    setIntent(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER))
  }

  private fun forwardIntent(intent: Intent?) {
    if (intent == null) return
    if (intent.action == Intent.ACTION_SEND || intent.action == Intent.ACTION_SEND_MULTIPLE) {
      if (HybridT3Platform.handleIncomingShareIntent(this, intent)) {
        clearNavigationIntent()
      }
      return
    }
    val shortcutHref = intent.getStringExtra(HybridT3Platform.EXTRA_SHORTCUT_HREF)
    if (!shortcutHref.isNullOrBlank()) {
      HybridT3Platform.handleAppShortcut(shortcutHref)
      clearNavigationIntent()
      return
    }
    var consumed = false
    val url = intent.dataString
    if (url != null) {
      if (
        url.startsWith("t3nitro://") ||
        url.startsWith("t3nitro-dev://") ||
        url.startsWith("t3code://") ||
        url.startsWith("t3code-dev://") ||
        url.startsWith("t3code-preview://") ||
        url.startsWith("https://app.t3.codes")
      ) {
        HybridT3Platform.handleOpenURL(url)
        consumed = true
      }
    }
    extractNotificationBody(intent)?.let { bodyJson ->
      HybridT3Platform.handleNotificationResponse(bodyJson)
      consumed = true
    }
    if (consumed) {
      clearNavigationIntent()
    }
  }

  private companion object {
    var latest: MainActivity? = null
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
