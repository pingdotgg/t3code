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
    val element = intent.getIntExtra(EXTRA_ELEMENT, -1).takeIf { it >= 0 } ?: return
    val name = intent.getStringExtra(EXTRA_NAME) ?: return
    val result = goAsync()
    Thread {
      try {
        T3AndroidHomeWidgetEdits.update(context) { edits ->
          val entry = edits.optJSONObject(key) ?: JSONObject()
          // Bumped on every tap, so the app's removal skips an entry tapped again while it synced.
          entry.put("rev", entry.optLong("rev") + 1)
          when (intent.action) {
            ACTION_TOGGLE -> {
              val item = intent.getIntExtra(EXTRA_ITEM, -1).takeIf { it >= 0 } ?: return@update
              val items = entry.optJSONObject("items") ?: JSONObject()
              // A second tap before the widget redraws carries the same rendered value; flip the
              // pending one instead, as the counter steps from its pending value.
              val pending = items.optJSONObject("$element.$item")?.takeIf { it.optString("text") == name }
              val done = pending?.let { !it.optBoolean("done") }
                ?: intent.getBooleanExtra(EXTRA_VALUE, false)
              items.put("$element.$item", JSONObject().put("text", name).put("done", done))
              entry.put("items", items)
            }
            ACTION_COUNTER -> {
              val counters = entry.optJSONObject("counters") ?: JSONObject()
              val current = HomeWidgetProvider.counterEdit(counters, element, name)
                ?: intent.getLongExtra(EXTRA_VALUE, 0L)
              // The server keeps counters within JavaScript's safe integers.
              val next = (current + intent.getLongExtra(EXTRA_DELTA, 0L))
                .coerceIn(-MAX_SAFE_INTEGER, MAX_SAFE_INTEGER)
              counters.put("$element", JSONObject().put("label", name).put("value", next))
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
    /** The list item text or counter label tapped, so the edit applies only while it matches. */
    private const val EXTRA_NAME = "name"
    private const val EXTRA_ELEMENT = "element"
    private const val EXTRA_ITEM = "item"
    private const val EXTRA_VALUE = "value"
    private const val EXTRA_DELTA = "delta"
    private const val MAX_SAFE_INTEGER = 9_007_199_254_740_991L

    fun toggleIntent(
      context: Context,
      target: HomeWidgetProvider.Target,
      element: Int,
      item: Int,
      text: String,
      done: Boolean,
    ): PendingIntent = broadcast(
      context,
      "${target.widgetId}:toggle:$element.$item".hashCode(),
      Intent(ACTION_TOGGLE)
        .putExtra(EXTRA_ITEM, item)
        .putExtra(EXTRA_NAME, text)
        .putExtra(EXTRA_VALUE, done),
      target,
      element,
    )

    /** Steps the latest stored value, not the rendered one, so quick taps add up. */
    fun counterIntent(
      context: Context,
      target: HomeWidgetProvider.Target,
      element: Int,
      label: String,
      baseValue: Long,
      delta: Long,
    ): PendingIntent = broadcast(
      context,
      "${target.widgetId}:counter:$element:${delta > 0}".hashCode(),
      Intent(ACTION_COUNTER)
        .putExtra(EXTRA_NAME, label)
        .putExtra(EXTRA_VALUE, baseValue)
        .putExtra(EXTRA_DELTA, delta),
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
