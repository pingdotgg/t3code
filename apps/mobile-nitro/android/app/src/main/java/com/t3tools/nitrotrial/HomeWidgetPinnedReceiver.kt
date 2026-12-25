package com.t3tools.nitrotrial

import android.appwidget.AppWidgetManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.margelo.nitro.app.t3platform.HybridT3Platform

/**
 * Gives a widget the app asked the launcher to place the agent widget it was placed for. Pinned
 * widgets skip the configuration screen. Not exported: only our pin request's callback reaches it.
 */
class HomeWidgetPinnedReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val key = intent.getStringExtra(HybridT3Platform.EXTRA_PINNED_WIDGET_KEY) ?: return
    val widgetId = intent.getIntExtra(
      AppWidgetManager.EXTRA_APPWIDGET_ID,
      AppWidgetManager.INVALID_APPWIDGET_ID,
    )
    if (widgetId == AppWidgetManager.INVALID_APPWIDGET_ID) return
    HomeWidgetProvider.selections(context).edit().putString(widgetId.toString(), key).apply()
    HomeWidgetProvider.update(context, AppWidgetManager.getInstance(context), widgetId)
  }
}
