package com.t3tools.nitrotrial

import android.appwidget.AppWidgetManager
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent

/** Refreshes Android widgets when a snapshot's expiry deadline arrives while the app is closed. */
class T3WidgetExpiryReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action == Intent.ACTION_BOOT_COMPLETED) {
      val stored = context.getSharedPreferences(EXPIRY_PREFS, Context.MODE_PRIVATE)
      for ((kind, value) in stored.all) {
        val deadlines = (value as? String)?.split(',')?.mapNotNull { it.toLongOrNull() }
          ?.toLongArray() ?: continue
        refreshWidget(context, kind)
        reschedule(context, kind, deadlines)
      }
      return
    }
    val kind = intent.getStringExtra(EXTRA_KIND) ?: return
    val remaining = intent.getLongArrayExtra(EXTRA_DEADLINES) ?: LongArray(0)
    refreshWidget(context, kind)
    reschedule(context, kind, remaining)
  }

  private fun refreshWidget(context: Context, kind: String) {
    val className = when (kind) {
      "SubscriptionUsage" -> SubscriptionUsageWidgetProvider::class.java.name
      "AgentActivity" -> AgentActivityWidgetProvider::class.java.name
      "HomeWidget" -> HomeWidgetProvider::class.java.name
      else -> return
    }
    val component = ComponentName(context.packageName, className)
    val ids = AppWidgetManager.getInstance(context).getAppWidgetIds(component)
    if (ids.isNotEmpty()) {
      context.sendBroadcast(
        Intent(AppWidgetManager.ACTION_APPWIDGET_UPDATE)
          .setComponent(component)
          .putExtra(AppWidgetManager.EXTRA_APPWIDGET_IDS, ids),
      )
    }
  }

  private fun reschedule(context: Context, kind: String, deadlines: LongArray) {
    val now = System.currentTimeMillis()
    val pending = deadlines.filter { it > now }.distinct().sorted()
    val editor = context.getSharedPreferences(EXPIRY_PREFS, Context.MODE_PRIVATE).edit()
    if (pending.isEmpty()) editor.remove(kind) else editor.putString(kind, pending.joinToString(","))
    editor.apply()

    val next = pending.firstOrNull() ?: return
    val nextIntent = Intent(context, T3WidgetExpiryReceiver::class.java)
      .setAction("$ACTION_PREFIX$kind")
      .putExtra(EXTRA_KIND, kind)
      .putExtra(EXTRA_DEADLINES, pending.drop(1).toLongArray())
    val operation = android.app.PendingIntent.getBroadcast(
      context,
      kind.hashCode(),
      nextIntent,
      android.app.PendingIntent.FLAG_UPDATE_CURRENT or android.app.PendingIntent.FLAG_IMMUTABLE,
    )
    context.getSystemService(android.app.AlarmManager::class.java)
      ?.set(android.app.AlarmManager.RTC, next, operation)
  }

  companion object {
    private const val EXPIRY_PREFS = "t3-widget-expiry"
    private const val ACTION_PREFIX = "com.t3tools.nitrotrial.WIDGET_EXPIRE."
    private const val EXTRA_KIND = "com.t3tools.nitrotrial.WIDGET_KIND"
    private const val EXTRA_DEADLINES = "com.t3tools.nitrotrial.WIDGET_DEADLINES"
  }
}
