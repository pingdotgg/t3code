package com.t3tools.nitrotrial

import android.app.Activity
import android.appwidget.AppWidgetManager
import android.content.Intent
import android.os.Bundle
import android.util.TypedValue
import android.view.ViewGroup
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

/** Lets the user pick which agent-made widget a placed Home Screen widget shows. */
class HomeWidgetConfigureActivity : Activity() {
  private var widgetId = AppWidgetManager.INVALID_APPWIDGET_ID

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    widgetId = intent?.extras?.getInt(
      AppWidgetManager.EXTRA_APPWIDGET_ID,
      AppWidgetManager.INVALID_APPWIDGET_ID,
    ) ?: AppWidgetManager.INVALID_APPWIDGET_ID
    if (widgetId == AppWidgetManager.INVALID_APPWIDGET_ID) {
      finish()
      return
    }
    // Backing out still places the widget, showing the newest agent widget. Before Android 12 the
    // host skips the first onUpdate for a configured widget, so draw it here.
    HomeWidgetProvider.update(this, AppWidgetManager.getInstance(this), widgetId)
    setResult(RESULT_OK, resultIntent())

    val payload = HomeWidgetProvider.readPayload(this)
    val widgets = HomeWidgetProvider.widgets(payload)
    val list = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      setPadding(dp(20), dp(24), dp(20), dp(24))
      fitsSystemWindows = true
    }
    list.addView(
      label(
        HomeWidgetProvider.text(payload, "chooseWidget") ?: getString(R.string.widget_home_choose),
        20f,
        bold = true,
      ),
    )
    if (widgets.isEmpty()) {
      list.addView(
        label(
          HomeWidgetProvider.text(payload, "empty") ?: getString(R.string.widget_home_empty),
          15f,
        ),
      )
    }
    for (widget in widgets) {
      val key = widget.optString("key")
      val row = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(0, dp(12), 0, dp(12))
        isClickable = true
        setOnClickListener { choose(key) }
        val ripple = TypedValue()
        if (context.theme.resolveAttribute(android.R.attr.selectableItemBackground, ripple, true)) {
          setBackgroundResource(ripple.resourceId)
        }
      }
      row.addView(label(widget.optString("title"), 16f))
      val environment = widget.optString("environmentLabel")
      if (environment.isNotBlank()) row.addView(label(environment, 13f, secondary = true))
      list.addView(row)
    }
    setContentView(ScrollView(this).apply { addView(list) })
  }

  private fun choose(key: String) {
    HomeWidgetProvider.selections(this).edit().putString(widgetId.toString(), key).apply()
    HomeWidgetProvider.update(this, AppWidgetManager.getInstance(this), widgetId)
    setResult(RESULT_OK, resultIntent())
    finish()
  }

  private fun resultIntent() =
    Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, widgetId)

  private fun label(text: String, size: Float, bold: Boolean = false, secondary: Boolean = false) =
    TextView(this).apply {
      this.text = text
      setTextSize(TypedValue.COMPLEX_UNIT_SP, size)
      if (bold) {
        setTypeface(typeface, android.graphics.Typeface.BOLD)
        setPadding(0, 0, 0, dp(12))
      }
      if (secondary) alpha = 0.6f
      layoutParams = LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT,
      )
    }

  private fun dp(value: Int) =
    TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), resources.displayMetrics)
      .toInt()
}
