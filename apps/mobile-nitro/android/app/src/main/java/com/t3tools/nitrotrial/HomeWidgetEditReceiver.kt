package com.t3tools.nitrotrial

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.margelo.nitro.app.t3platform.T3AndroidHomeWidgetEdits
import org.json.JSONObject

/**
 * Records a tap on a toggleable list item or a counter until the app syncs it to the server.
 * Not exported: only this app's own widget PendingIntents reach it.
 */
class HomeWidgetEditReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val key = intent.getStringExtra(EXTRA_KEY) ?: return
    val base = intent.getStringExtra(EXTRA_BASE) ?: return
    val element = intent.getIntExtra(EXTRA_ELEMENT, -1).takeIf { it >= 0 } ?: return
    val result = goAsync()
    Thread {
      try {
        T3AndroidHomeWidgetEdits.update(context) { edits ->
          // Taps made against an older version of the widget are dropped, as the server would.
          val entry = edits.optJSONObject(key)?.takeIf { it.optString("base") == base }
            ?: JSONObject().put("base", base)
          when (intent.action) {
            ACTION_TOGGLE -> {
              val item = intent.getIntExtra(EXTRA_ITEM, -1).takeIf { it >= 0 } ?: return@update
              val items = entry.optJSONObject("items") ?: JSONObject()
              items.put("$element.$item", intent.getBooleanExtra(EXTRA_VALUE, false))
              entry.put("items", items)
            }
            ACTION_COUNTER -> {
              val counters = entry.optJSONObject("counters") ?: JSONObject()
              counters.put("$element", intent.getIntExtra(EXTRA_VALUE, 0))
              entry.put("counters", counters)
            }
            else -> return@update
          }
          edits.put(key, entry)
        }
        HomeWidgetProvider.updateAll(context)
      } finally {
        result.finish()
      }
    }.start()
  }

  companion object {
    private const val ACTION_TOGGLE = "com.t3tools.nitrotrial.HOME_WIDGET_TOGGLE"
    private const val ACTION_COUNTER = "com.t3tools.nitrotrial.HOME_WIDGET_COUNTER"
    private const val EXTRA_KEY = "key"
    private const val EXTRA_BASE = "base"
    private const val EXTRA_ELEMENT = "element"
    private const val EXTRA_ITEM = "item"
    private const val EXTRA_VALUE = "value"

    fun toggleIntent(
      context: Context,
      target: HomeWidgetProvider.Target,
      element: Int,
      item: Int,
      done: Boolean,
    ): PendingIntent = broadcast(
      context,
      "${target.widgetId}:toggle:$element.$item".hashCode(),
      Intent(ACTION_TOGGLE)
        .putExtra(EXTRA_ITEM, item)
        .putExtra(EXTRA_VALUE, done),
      target,
      element,
    )

    /** Carries the counter's next value, so a repeated or late tap cannot double count. */
    fun counterIntent(
      context: Context,
      target: HomeWidgetProvider.Target,
      element: Int,
      value: Int,
    ): PendingIntent = broadcast(
      context,
      "${target.widgetId}:counter:$element:${value > 0}:$value".hashCode(),
      Intent(ACTION_COUNTER).putExtra(EXTRA_VALUE, value),
      target,
      element,
    )

    private fun broadcast(
      context: Context,
      requestCode: Int,
      intent: Intent,
      target: HomeWidgetProvider.Target,
      element: Int,
    ): PendingIntent {
      intent.setClass(context, HomeWidgetEditReceiver::class.java)
        .putExtra(EXTRA_KEY, target.key)
        .putExtra(EXTRA_BASE, target.base)
        .putExtra(EXTRA_ELEMENT, element)
      return PendingIntent.getBroadcast(
        context,
        requestCode,
        intent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
    }
  }
}
