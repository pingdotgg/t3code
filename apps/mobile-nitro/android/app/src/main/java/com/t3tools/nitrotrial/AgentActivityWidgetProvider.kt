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
import java.time.Instant

class AgentActivityWidgetProvider : AppWidgetProvider() {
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
    val views = RemoteViews(context.packageName, R.layout.widget_agent_activity)
    val raw = context.getSharedPreferences("t3-widgets", Context.MODE_PRIVATE)
      .getString("AgentActivity", null)
    val payload = raw?.let { runCatching { JSONObject(it) }.getOrNull() }
    val isDark = (context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
      Configuration.UI_MODE_NIGHT_YES

    val bgColor = Color.parseColor(if (isDark) "#1C1C1E" else "#FFFFFF")
    val primaryColor = Color.parseColor(if (isDark) "#FFFFFF" else "#111827")
    val secondaryColor = Color.parseColor(if (isDark) "#AEAEB2" else "#6B7280")

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
      views.setColorStateList(
        R.id.activity_widget_root,
        "setBackgroundTintList",
        ColorStateList.valueOf(bgColor),
      )
      views.setColorStateList(
        R.id.activity_widget_logo,
        "setImageTintList",
        ColorStateList.valueOf(primaryColor),
      )
    } else {
      views.setInt(R.id.activity_widget_root, "setBackgroundColor", bgColor)
    }

    val textObj = payload?.optJSONObject("text")
    val outOfDateLabel = textObj?.optString("outOfDate")?.takeIf { it.isNotBlank() } ?: "Out of date"
    val staleAtMs = payload?.optDouble("staleAt", Double.NaN)
      ?.takeIf { !it.isNaN() && it > 0.0 }
      ?.toLong()
    val updatedMs = payload?.optString("updatedAt")?.let {
      runCatching { Instant.parse(it).toEpochMilli() }.getOrNull()
    }
    val stale = when {
      staleAtMs != null -> System.currentTimeMillis() >= staleAtMs
      updatedMs != null -> System.currentTimeMillis() - updatedMs >= STALE_AFTER_MS
      else -> false
    }

    val activitiesArr = payload?.optJSONArray("activities") ?: JSONArray()
    val rows = ArrayList<Row>()
    for (i in 0 until activitiesArr.length()) {
      val obj = activitiesArr.optJSONObject(i) ?: continue
      val rawPhase = obj.optString("phase", "running")
      val isTerminal = rawPhase == "completed" || rawPhase == "failed"
      val phase = if (stale && !isTerminal) "stale" else rawPhase
      val status = if (stale && !isTerminal) outOfDateLabel else obj.optString("status", "")
      rows.add(
        Row(
          threadTitle = obj.optString("threadTitle", ""),
          projectTitle = obj.optString("projectTitle", ""),
          phase = phase,
          status = status,
          deepLink = obj.optString("deepLink", "/"),
        ),
      )
    }
    rows.sortBy { phasePriority(it.phase) }

    val visibleAttention = rows.count {
      it.phase == "waiting_for_approval" || it.phase == "waiting_for_input"
    }
    val workingCount = rows.count { it.phase == "running" || it.phase == "starting" }
    val activeCount = payload?.optInt("activeCount", workingCount + visibleAttention)
      ?.coerceAtLeast(0) ?: 0
    val total = (payload?.opt("attentionCount") as? Number)?.toDouble()
    val attentionCount = when {
      stale -> 0
      total != null && total % 1 == 0.0 && total >= visibleAttention && total <= activeCount ->
        total.toInt()
      else -> minOf(visibleAttention, activeCount)
    }

    val summary = when {
      attentionCount > 0 ->
        textObj?.optJSONObject("needAttention")?.optString(attentionCount.toString())
          ?.takeIf { it.isNotBlank() }
          ?: "$attentionCount need${if (attentionCount == 1) "s" else ""} attention"
      workingCount > 0 ->
        textObj?.optJSONObject("active")?.optString(activeCount.toString())
          ?.takeIf { it.isNotBlank() }
          ?: "$activeCount active"
      rows.any { it.phase == "stale" } -> outOfDateLabel
      rows.any { it.phase == "failed" } ->
        textObj?.optString("failed")?.takeIf { it.isNotBlank() } ?: "Failed"
      rows.isNotEmpty() ->
        textObj?.optString("done")?.takeIf { it.isNotBlank() } ?: "Done"
      else -> "T3 Code"
    }

    val summaryColor = rows.firstOrNull()?.let { phaseColor(it.phase, isDark) } ?: primaryColor
    views.setTextViewText(R.id.activity_widget_summary, summary)
    views.setTextColor(R.id.activity_widget_summary, summaryColor)

    views.removeAllViews(R.id.activity_widget_rows)
    if (rows.isNotEmpty()) {
      views.setViewVisibility(R.id.activity_widget_empty, View.GONE)
      for (row in rows.take(4)) {
        val rowView = RemoteViews(context.packageName, R.layout.widget_agent_activity_row)
        rowView.setTextViewText(R.id.activity_row_title, row.threadTitle)
        rowView.setTextColor(R.id.activity_row_title, primaryColor)
        rowView.setTextViewText(R.id.activity_row_project, row.projectTitle)
        rowView.setTextColor(R.id.activity_row_project, secondaryColor)
        rowView.setTextViewText(R.id.activity_row_status, row.status)
        rowView.setTextColor(R.id.activity_row_status, phaseColor(row.phase, isDark))
        // The root intent covers the whole widget, so each row opens its own thread.
        threadUrl(row.deepLink)?.let {
          rowView.setOnClickPendingIntent(R.id.activity_row_root, openIntent(context, widgetId, it))
        }
        views.addView(R.id.activity_widget_rows, rowView)
      }
    } else {
      val emptyMsg = if (stale && activeCount > 0) {
        outOfDateLabel
      } else if (payload != null) {
        payload.optString("subtitle").takeIf { it.isNotBlank() }
          ?: textObj?.optString("noActiveAgents")?.takeIf { it.isNotBlank() }
          ?: "No active agents"
      } else {
        "Open T3 Code to load agent activity"
      }
      views.setTextViewText(R.id.activity_widget_empty, emptyMsg)
      views.setTextColor(R.id.activity_widget_empty, secondaryColor)
      views.setViewVisibility(R.id.activity_widget_empty, View.VISIBLE)
    }

    val targetUrl = rows.firstOrNull()?.let { threadUrl(it.deepLink) } ?: "t3nitro://"
    views.setOnClickPendingIntent(
      R.id.activity_widget_root,
      openIntent(context, widgetId, targetUrl),
    )

    manager.updateAppWidget(widgetId, views)
  }

  private fun threadUrl(deepLink: String): String? =
    if (deepLink.startsWith("/") && !deepLink.startsWith("//")) {
      "t3nitro://${deepLink.removePrefix("/")}"
    } else {
      null
    }

  /** Intents to different threads stay distinct under one request code because their data differs. */
  private fun openIntent(context: Context, widgetId: Int, url: String): PendingIntent =
    PendingIntent.getActivity(
      context,
      widgetId + 10_000,
      Intent(context, MainActivity::class.java).apply {
        action = Intent.ACTION_VIEW
        data = Uri.parse(url)
        flags = Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
      },
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

  private data class Row(
    val threadTitle: String,
    val projectTitle: String,
    val phase: String,
    val status: String,
    val deepLink: String,
  )

  private fun phasePriority(phase: String): Int = when (phase) {
    "waiting_for_approval", "waiting_for_input" -> 0
    "failed" -> 1
    "running", "starting" -> 2
    else -> 3
  }

  private fun phaseColor(phase: String, isDark: Boolean): Int = Color.parseColor(
    when (phase) {
      "waiting_for_approval" -> if (isDark) "#FCD34D" else "#D97706"
      "waiting_for_input" -> if (isDark) "#A5B4FC" else "#4F46E5"
      "failed" -> if (isDark) "#FCA5A5" else "#DC2626"
      "completed" -> if (isDark) "#6EE7B7" else "#059669"
      "stale" -> if (isDark) "#94A3B8" else "#64748B"
      else -> if (isDark) "#7DD3FC" else "#0284C7"
    },
  )

  companion object {
    private const val STALE_AFTER_MS = 10 * 60 * 1000L
  }
}
