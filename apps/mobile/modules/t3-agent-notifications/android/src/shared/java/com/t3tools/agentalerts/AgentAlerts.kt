package com.t3tools.agentalerts

import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.RemoteInput
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.graphics.drawable.Icon
import android.net.ConnectivityManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.service.notification.StatusBarNotification
import android.text.StaticLayout
import android.text.TextPaint
import android.util.TypedValue
import android.widget.Toast
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

/**
 * What an alert about one thread does after the relay's push has shown it. JavaScript reads from
 * the host what the agent asks, and the alert then shows that text with its buttons. The text
 * never passes through the relay or Google.
 *
 * Everything lives in the notification itself, so an alert that is gone leaves nothing behind.
 */
class AgentAlerts(
  private val service: Class<out BackgroundTaskService>,
  private val receiver: Class<out BroadcastReceiver>
) {
  private val main = Handler(Looper.getMainLooper())

  /** Marks an alert with the thread it is about. Grouped alerts have no single thread. */
  fun extras(data: Map<String, String>): Bundle {
    val thread = data["alert_group"]?.takeIf { it.isNotBlank() } ?: return Bundle.EMPTY
    return Bundle().apply {
      putString(THREAD, thread)
      putString(ALERT, data["alert_id"])
      putLong(AT, data["updated_at"]?.toLongOrNull() ?: 0)
      putBoolean(WAITING, waits(data))
    }
  }

  /** Asks for the details of an alert that was just shown. */
  fun posted(context: Context, tag: String, data: Map<String, String>) {
    val thread = data["alert_group"]?.takeIf { it.isNotBlank() } ?: return
    if (waits(data) || phase(data) == "completed") {
      load(context, tag, data["alert_id"].orEmpty(), thread)
    }
  }

  private fun load(context: Context, tag: String, alert: String, thread: String) {
    val request = JSONObject().put("kind", "load").put("thread", ids(thread) ?: return)
    BackgroundTaskService.runForAlert(context, service, tag, alert, request)
  }

  /** The environment and thread that `alert_group` names. */
  private fun ids(thread: String): JSONArray? = runCatching { JSONArray(thread) }.getOrNull()

  // Relays older than `alert_phase` start the alert's text with the same word for each phase.
  private fun phase(data: Map<String, String>): String? =
    data["alert_phase"] ?: when (data["alert_body"]?.substringBefore(':')) {
      "Approval" -> "waiting_for_approval"
      "Input" -> "waiting_for_input"
      "Done" -> "completed"
      else -> null
    }

  private fun waits(data: Map<String, String>) =
    phase(data).let { it == "waiting_for_approval" || it == "waiting_for_input" }

  /** The host reported at [at] that [thread] no longer waits. A newer alert stays. */
  fun answered(context: Context, thread: String, at: Long) {
    for (alert in waiting(context)) {
      val extras = alert.notification.extras
      if (extras.getString(THREAD) == thread && extras.getLong(AT) <= at) cancel(context, alert)
    }
  }

  /**
   * [waits] maps each thread of [environmentId] that waits for the user now to its request, which
   * is empty when the app cannot name it.
   */
  fun sync(context: Context, environmentId: String, waits: Map<String, String>) {
    for (alert in waiting(context)) {
      val extras = alert.notification.extras
      val thread = extras.getString(THREAD).orEmpty()
      if (ids(thread)?.optString(0) != environmentId) continue
      val now = waits[thread]
      val shown = details(alert)?.optString("subject") ?: now
      // The list can lag behind the push that raised this alert, so the host has the last word.
      if (now == null || (now != "" && now != shown)) {
        load(context, alert.tag, extras.getString(ALERT).orEmpty(), thread)
      }
    }
  }

  fun cancelTasks(context: Context) = BackgroundTaskService.cancelAlertJobs(context, service)

  /** Applies JavaScript's answer, then calls [done] once the alert shows everything it will. */
  internal fun finished(
    context: Context,
    tag: String,
    alertId: String,
    result: JSONObject,
    done: () -> Unit
  ) {
    val alert = find(context, tag, alertId) ?: return done()
    val sending = alert.notification.extras.getBoolean(SENDING)
    val waited = alert.notification.extras.getBoolean(WAITING)
    val waits = result.optBoolean("waiting")
    val details = result.optJSONObject("alert")
    val failure = result.optString("failed")
    val stale = result.optString("stale")
    when {
      failure != "" -> fail(context, alert, failure)
      // Someone has to see that the press did nothing, so a change of the thread no longer clears it.
      stale != "" ->
        post(context, alert, Look(stale, null, alertAgain = true, waiting = false))
      !result.has("waiting") ->
        if (sending) fail(context, alert, details(alert)?.optString("failedText").orEmpty())
      !waits && (waited || sending) -> cancel(context, alert)
      // The thread asked something since it finished, and the relay is about to say so.
      waits && !waited -> Unit
      details != null -> return show(context, alert, details, sending, done)
      // Answered, but the thread now waits for something only the app can show.
      sending -> fail(context, alert, result.optString("lockedText"))
    }
    done()
  }

  private fun show(
    context: Context,
    alert: StatusBarNotification,
    details: JSONObject,
    alertAgain: Boolean,
    done: () -> Unit
  ) {
    val text = details.optString("text")
    val buttons = details.optJSONArray("buttons") ?: JSONArray()
    val approves = (0 until buttons.length()).any {
      buttons.getJSONObject(it).optString("kind") == APPROVE
    }
    // An approval is only offered under the whole of what it approves.
    if (approves && !(details.optBoolean("whole") && fits(context, text))) {
      if (alertAgain) fail(context, alert, details.optString("lockedText"))
      return done()
    }
    // A banner shows one line of the text above its buttons, and an open alert can change to the
    // next request under someone's finger. Approve comes when the text has had time to be read.
    val wait = if (approves && showsBanner(context)) BANNER_MS else 0
    post(context, alert, Look(text, details, buttons = wait == 0L, alertAgain = alertAgain))
    if (wait == 0L) return done()
    main.postDelayed({
      find(context, alert.tag, alert.notification.extras.getString(ALERT).orEmpty())
        ?.takeUnless { it.notification.extras.getBoolean(SENDING) }
        ?.takeIf { details(it)?.optString("subject") == details.optString("subject") }
        ?.let { post(context, it, Look(text, details, buttons = true)) }
      done()
    }, wait)
  }

  private fun fail(context: Context, alert: StatusBarNotification, text: String) =
    post(context, alert, Look(text, details(alert), alertAgain = true))

  private data class Look(
    val text: String,
    val details: JSONObject?,
    val buttons: Boolean = false,
    val alertAgain: Boolean = false,
    val sending: Boolean = false,
    /** Whether an answer from elsewhere still clears the alert. */
    val waiting: Boolean = true
  )

  private fun post(context: Context, alert: StatusBarNotification, look: Look) {
    // The builder adds buttons but cannot take away those the notification already has.
    val current = alert.notification.clone().apply { actions = null }
    val builder = Notification.Builder.recoverBuilder(context, current)
      .setContentText(look.text)
      .setStyle(Notification.BigTextStyle().bigText(look.text))
      .setOnlyAlertOnce(!look.alertAgain)
    if (look.buttons && look.details != null) {
      for (button in buttons(context, alert, look.details)) builder.addAction(button)
    }
    builder.addExtras(
      Bundle().apply {
        putString(DETAILS, look.details?.toString())
        putBoolean(SENDING, look.sending)
        putBoolean(WAITING, look.waiting && alert.notification.extras.getBoolean(WAITING))
      }
    )
    look.details?.optString("lockedText")?.takeIf { it.isNotEmpty() }?.let {
      builder.setPublicVersion(locked(context, alert.notification, it))
    }
    manager(context).notify(alert.tag, alert.id, builder.build())
  }

  /** What a lock screen that hides content shows: that an agent needs something, not what. */
  private fun locked(context: Context, notification: Notification, text: String): Notification {
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(context, notification.channelId)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(context)
    }
    return builder.setSmallIcon(notification.smallIcon).setContentTitle(text).build()
  }

  private fun buttons(
    context: Context,
    alert: StatusBarNotification,
    details: JSONObject
  ): Array<Notification.Action> {
    val buttons = details.optJSONArray("buttons") ?: return emptyArray()
    return Array(buttons.length()) { index ->
      val button = buttons.getJSONObject(index)
      val kind = button.optString("kind")
      val pressed = Intent(context, receiver)
        // Intents that differ only in extras would share one PendingIntent.
        .setData(Uri.fromParts("t3-alert", "${alert.tag}#${details.optString("subject")}", kind))
        .putExtra(TAG, alert.tag)
        .putExtra(SUBJECT, details.optString("subject"))
        .putExtra(BUTTON, index)
        .putExtra(STALE, details.optString("staleText"))
      val mutable = if (kind == REPLY && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        PendingIntent.FLAG_MUTABLE
      } else if (kind == REPLY) {
        0
      } else {
        PendingIntent.FLAG_IMMUTABLE
      }
      val intent = PendingIntent.getBroadcast(
        context,
        index,
        pressed,
        PendingIntent.FLAG_UPDATE_CURRENT or mutable
      )
      val label = button.optString("label")
      val action = Notification.Action.Builder(null as Icon?, label, intent)
      if (kind == REPLY) {
        val choices = button.optJSONArray("choices") ?: JSONArray()
        action.addRemoteInput(
          RemoteInput.Builder(TEXT)
            .setLabel(label)
            .setChoices(Array<CharSequence>(choices.length()) { choices.getString(it) })
            .setAllowFreeFormInput(!button.optBoolean("choicesOnly"))
            .build()
        )
      }
      // A reply starts the agent, so it needs the same proof as an approval.
      if (kind != DENY && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        action.setAuthenticationRequired(true)
      }
      action.build()
    }
  }

  /** A button was pressed. It only ever acts on the request it was shown under. */
  fun pressed(context: Context, intent: Intent) {
    val alert = find(context, intent.getStringExtra(TAG).orEmpty())
    val details = alert?.let(::details)
    if (details == null || details.optString("subject") != intent.getStringExtra(SUBJECT)) {
      toast(context, intent.getStringExtra(STALE).orEmpty())
      // A reply typed under the alert that this one replaced shows as being sent until an update.
      if (alert != null) manager(context).notify(alert.tag, alert.id, alert.notification)
    } else if (!alert.notification.extras.getBoolean(SENDING)) {
      val button = details.getJSONArray("buttons").getJSONObject(intent.getIntExtra(BUTTON, 0))
      val network = context.getSystemService(ConnectivityManager::class.java).activeNetwork
      when {
        // Android 12 asks for the unlock itself.
        Build.VERSION.SDK_INT < Build.VERSION_CODES.S && button.optString("kind") != DENY &&
          context.getSystemService(KeyguardManager::class.java).isDeviceLocked ->
          toast(context, details.optString("unlockText"))
        network == null -> fail(context, alert, details.optString("failedText"))
        else -> {
          val text = RemoteInput.getResultsFromIntent(intent)?.getCharSequence(TEXT)?.toString()
          answer(context, alert, button.getJSONObject("answer"), text)
        }
      }
    }
  }

  private fun answer(
    context: Context,
    alert: StatusBarNotification,
    answer: JSONObject,
    text: String?
  ) {
    val extras = alert.notification.extras
    val request = JSONObject()
      .put("kind", "answer")
      .put("thread", ids(extras.getString(THREAD).orEmpty()))
      .put("answer", answer)
      // The same id on every attempt, so the host takes the answer once.
      .put("commandId", UUID.randomUUID().toString())
      .put("at", System.currentTimeMillis())
      .putOpt("text", text)
    val details = details(alert)
    val sending = details?.optString("sendingText").orEmpty()
    post(context, alert, Look(sending, details, sending = true))
    val alertId = extras.getString(ALERT).orEmpty()
    BackgroundTaskService.runForAlert(context, service, alert.tag, alertId, request)
  }

  // The expanded alert shows nine lines of text above its buttons and cuts the rest.
  private fun fits(context: Context, text: String): Boolean {
    val metrics = context.resources.displayMetrics
    val paint = TextPaint().apply {
      textSize = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, 14f, metrics)
    }
    val width = metrics.widthPixels.coerceAtMost(metrics.heightPixels) - dp(context, 112f)
    val layout = StaticLayout.Builder.obtain(text, 0, text.length, paint, width).build()
    return layout.lineCount <= 8 && layout.height <= dp(context, 160f)
  }

  private fun dp(context: Context, value: Float) = TypedValue.applyDimension(
    TypedValue.COMPLEX_UNIT_DIP,
    value,
    context.resources.displayMetrics
  ).toInt()

  private fun showsBanner(context: Context) =
    context.getSystemService(PowerManager::class.java).isInteractive &&
      !context.getSystemService(KeyguardManager::class.java).isKeyguardLocked

  private fun toast(context: Context, text: String) {
    if (text != "") Toast.makeText(context, text, Toast.LENGTH_LONG).show()
  }

  private fun details(alert: StatusBarNotification): JSONObject? =
    alert.notification.extras.getString(DETAILS)?.let(::JSONObject)

  private fun find(context: Context, tag: String, alertId: String? = null) =
    manager(context).activeNotifications.firstOrNull {
      it.tag == tag &&
        (alertId == null || it.notification.extras.getString(ALERT) == alertId)
    }

  private fun waiting(context: Context) = manager(context).activeNotifications.filter {
    it.notification.extras.getBoolean(WAITING)
  }

  private fun cancel(context: Context, alert: StatusBarNotification) =
    manager(context).cancel(alert.tag, alert.id)

  private fun manager(context: Context) = context.getSystemService(NotificationManager::class.java)

  private companion object {
    const val APPROVE = "approve"
    const val DENY = "deny"
    const val REPLY = "reply"

    // Longer than Android keeps a banner up.
    const val BANNER_MS = 7_000L

    const val THREAD = "t3.thread"
    const val ALERT = "t3.alert"
    const val AT = "t3.at"
    const val WAITING = "t3.waiting"
    const val DETAILS = "t3.details"
    const val SENDING = "t3.sending"

    const val TAG = "tag"
    const val SUBJECT = "subject"
    const val BUTTON = "button"
    const val STALE = "stale"
    const val TEXT = "text"
  }
}
