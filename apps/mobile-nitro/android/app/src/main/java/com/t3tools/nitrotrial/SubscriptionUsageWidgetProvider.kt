package com.t3tools.nitrotrial

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.view.View
import android.widget.RemoteViews
import org.json.JSONArray
import org.json.JSONObject
import java.text.DateFormat
import java.util.Date

class SubscriptionUsageWidgetProvider : AppWidgetProvider() {
  override fun onUpdate(
    context: Context,
    appWidgetManager: AppWidgetManager,
    appWidgetIds: IntArray,
  ) {
    for (widgetId in appWidgetIds) {
      updateWidget(context, appWidgetManager, widgetId)
    }
  }

  private fun updateWidget(
    context: Context,
    manager: AppWidgetManager,
    widgetId: Int,
  ) {
    val views = RemoteViews(context.packageName, R.layout.widget_subscription_usage)
    val raw = context.getSharedPreferences("t3-widgets", Context.MODE_PRIVATE)
      .getString("SubscriptionUsage", null)
    val snapshot = raw?.let { runCatching { JSONObject(it) }.getOrNull() }
    val now = System.currentTimeMillis()

    val night = (context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
      Configuration.UI_MODE_NIGHT_YES
    val theme = snapshot?.optJSONObject("theme")
    val mode = theme?.optString("mode", "auto") ?: "auto"
    val appearance = when (mode) {
      "light" -> "light"
      "dark" -> "dark"
      else -> if (night) "dark" else "light"
    }
    val palette = theme?.optJSONObject(appearance)
    val isDark = appearance == "dark"
    val surfaceColor = parseColorOr(palette?.optString("background"), if (isDark) "#1C1C1E" else "#FFFFFF")
    val foregroundColor = parseColorOr(palette?.optString("foreground"), if (isDark) "#FFFFFF" else "#111827")
    val secondaryColor = parseColorOr(palette?.optString("secondary"), if (isDark) "#AEAEB2" else "#6B7280")
    val dangerColor = parseColorOr(palette?.optString("danger"), if (isDark) "#FCA5A5" else "#DC2626")

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      views.setColorStateList(R.id.widget_root, "setBackgroundTintList", ColorStateList.valueOf(surfaceColor))
    } else {
      views.setInt(R.id.widget_root, "setBackgroundColor", surfaceColor)
    }

    val showUsed = snapshot?.optBoolean("showUsed", false) ?: false
    val textObj = snapshot?.optJSONObject("text")
    val percentTemplate = if (showUsed) {
      textObj?.optString("percentUsed")?.takeIf { it.isNotBlank() } ?: "{used}% used"
    } else {
      textObj?.optString("percentLeft")?.takeIf { it.isNotBlank() } ?: "{remaining}% left"
    }
    val percentToken = if (showUsed) "{used}" else "{remaining}"
    val refreshLabel = textObj?.optString("refresh")?.takeIf { it.isNotBlank() } ?: "Open T3 to refresh"
    val asOfTemplate = textObj?.optString("asOf")?.takeIf { it.isNotBlank() } ?: "As of {time}"
    val tapToConnect = textObj?.optString("tapToConnect")?.takeIf { it.isNotBlank() } ?: "Tap to connect in T3"
    val moreInApp = textObj?.optJSONObject("moreInApp")

    val providers = snapshot?.optJSONArray("providers") ?: defaultProviders()
    val lines = ArrayList<WidgetLine>()
    var dropped = 0

    for (i in 0 until providers.length()) {
      val provider = providers.optJSONObject(i) ?: continue
      val name = provider.optString("name", "")
      val detail = provider.optString("detail", "")
      val expiresAt = provider.optLong("expiresAt", 0L)
      val windows = provider.optJSONArray("windows") ?: JSONArray()
      val totalWindows = provider.optInt("totalWindows", windows.length())
      val stale = windows.length() > 0 && expiresAt > 0L && now >= expiresAt

      if (stale || windows.length() == 0) {
        lines.add(WidgetLine.Note(name, if (stale) refreshLabel else detail))
      } else {
        val windowList = ArrayList<JSONObject>()
        for (j in 0 until windows.length()) {
          windows.optJSONObject(j)?.let { windowList.add(it) }
        }
        windowList.sortBy { w ->
          when (w.optString("kind")) {
            "session" -> 0
            "weekly" -> 1
            else -> 2
          }
        }
        dropped += (totalWindows - windowList.size).coerceAtLeast(0)
        for (w in windowList) {
          lines.add(
            WidgetLine.Window(
              label = "$name ${w.optString("label", "")}".trim(),
              remaining = w.optInt("remaining", 0).coerceIn(0, 100),
              tintColor = parseColorOr(
                provider.optJSONObject("colors")?.optString(appearance),
                if (name == "Claude") "#D97757" else if (isDark) "#E6E6E6" else "#3C3C43",
              ),
            ),
          )
        }
      }
    }

    val maxRows = 4
    val shown = if (lines.size > maxRows) lines.take(maxRows) else lines
    val hidden = (lines.size - shown.size) + dropped

    views.removeAllViews(R.id.widget_rows)
    for (line in shown) {
      val rowView = RemoteViews(context.packageName, R.layout.widget_subscription_usage_row)
      when (line) {
        is WidgetLine.Note -> {
          rowView.setTextViewText(R.id.row_label, line.provider)
          rowView.setTextColor(R.id.row_label, foregroundColor)
          rowView.setTextViewText(R.id.row_value, line.message)
          rowView.setTextColor(R.id.row_value, secondaryColor)
          rowView.setViewVisibility(R.id.row_progress, View.GONE)
        }
        is WidgetLine.Window -> {
          val displayed = (if (showUsed) 100 - line.remaining else line.remaining).coerceIn(0, 100)
          rowView.setTextViewText(R.id.row_label, line.label)
          rowView.setTextColor(R.id.row_label, secondaryColor)
          rowView.setTextViewText(R.id.row_value, percentTemplate.replace(percentToken, displayed.toString()))
          rowView.setTextColor(R.id.row_value, if (line.remaining <= 10) dangerColor else foregroundColor)
          rowView.setViewVisibility(R.id.row_progress, View.VISIBLE)
          rowView.setProgressBar(R.id.row_progress, 100, displayed, false)
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            rowView.setColorStateList(
              R.id.row_progress,
              "setProgressTintList",
              ColorStateList.valueOf(line.tintColor),
            )
          }
        }
      }
      views.addView(R.id.widget_rows, rowView)
    }

    if (hidden > 0) {
      val overflowText = moreInApp?.optString(hidden.toString())?.takeIf { it.isNotBlank() }
        ?: "$hidden more in T3"
      views.setTextViewText(R.id.widget_overflow, overflowText)
      views.setTextColor(R.id.widget_overflow, secondaryColor)
      views.setViewVisibility(R.id.widget_overflow, View.VISIBLE)
    } else {
      views.setViewVisibility(R.id.widget_overflow, View.GONE)
    }

    val checkedAt = snapshot?.optLong("checkedAt", 0L) ?: 0L
    val footer = if (checkedAt > 0L) {
      val formatted = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT)
        .format(Date(checkedAt))
      asOfTemplate.replace("{time}", formatted)
    } else {
      tapToConnect
    }
    views.setTextViewText(R.id.widget_footer, footer)
    views.setTextColor(R.id.widget_footer, secondaryColor)

    val url = snapshot?.optString("url")?.takeIf { it.isNotBlank() }
      ?: "t3nitro://settings/usage?tab=limits"
    val openIntent = Intent(context, MainActivity::class.java).apply {
      action = Intent.ACTION_VIEW
      data = Uri.parse(url)
      flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
    }
    val pendingIntent = PendingIntent.getActivity(
      context,
      widgetId,
      openIntent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
    views.setOnClickPendingIntent(R.id.widget_root, pendingIntent)

    manager.updateAppWidget(widgetId, views)
  }

  private sealed class WidgetLine {
    data class Note(val provider: String, val message: String) : WidgetLine()
    data class Window(val label: String, val remaining: Int, val tintColor: Int) : WidgetLine()
  }

  private fun defaultProviders(): JSONArray = JSONArray().apply {
    put(JSONObject().put("name", "Codex").put("detail", "Open T3 to connect"))
    put(JSONObject().put("name", "Claude").put("detail", "Open T3 to connect"))
  }

  private fun parseColorOr(hex: String?, fallback: String): Int {
    if (!hex.isNullOrBlank()) {
      runCatching { return Color.parseColor(hex) }
    }
    return Color.parseColor(fallback)
  }
}
