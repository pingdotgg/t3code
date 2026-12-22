package com.t3tools.nitrotrial

import android.app.Activity
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Bundle
import com.margelo.nitro.app.t3platform.HybridT3Platform
import org.json.JSONObject

/**
 * Hands a widget button's prompt or task run to JS, then brings the app forward.
 * Not exported: an exported entry point would let any app send prompts to agents.
 */
class HomeWidgetActionActivity : Activity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    intent.getStringExtra(EXTRA_REQUEST)?.let(HybridT3Platform::handleWidgetAction)
    startActivity(
      Intent(this, MainActivity::class.java)
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT),
    )
    finish()
  }

  companion object {
    private const val EXTRA_REQUEST = "com.t3tools.nitrotrial.WIDGET_ACTION_REQUEST"

    fun pendingIntent(context: Context, requestCode: Int, request: JSONObject): PendingIntent =
      PendingIntent.getActivity(
        context,
        requestCode,
        Intent(context, HomeWidgetActionActivity::class.java)
          .putExtra(EXTRA_REQUEST, request.toString())
          .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
  }
}
