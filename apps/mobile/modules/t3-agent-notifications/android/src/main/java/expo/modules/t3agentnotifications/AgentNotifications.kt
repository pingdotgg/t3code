package expo.modules.t3agentnotifications

import android.app.NotificationChannel
import android.app.Notification
import android.app.AlarmManager
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.ProcessLifecycleOwner
import com.google.firebase.messaging.RemoteMessage
import expo.modules.notifications.service.ExpoFirebaseMessagingService
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicBoolean

class AgentMessagingService : ExpoFirebaseMessagingService() {
  override fun onMessageReceived(remoteMessage: RemoteMessage) {
    if (remoteMessage.data["t3_kind"] == "agent_activity") {
      AgentNotifications.receive(this, remoteMessage.data)
    } else {
      super.onMessageReceived(remoteMessage)
    }
  }
}

class AgentActivityDismissReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    AgentNotifications.dismiss(context)
  }
}

class AgentActivityExpiryReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    AgentNotifications.expire(context)
  }
}

/** Handles data pushes natively so delivery does not depend on a running JS bridge. */
object AgentNotifications {
  private const val STORE = "t3-agent-notifications"
  private const val ACTIVITY_CHANNEL = "agent-activity"
  private const val ALERT_CHANNEL = "agent-alerts"
  private const val ACTIVITY_TAG = "t3-agent-activity"
  private const val ALERT_TAG = "t3-agent-alert"
  private const val ALERT_THREAD_TAG = "$ALERT_TAG-thread:"
  private const val EXTRA_THREAD_GROUP = "t3_thread_group"
  private const val EXTRA_THREAD_GROUPS = "t3_thread_groups"
  private const val EXTRA_ALERT_PATH = "t3_alert_path"
  private const val EXTRA_ALERT_PATHS = "t3_alert_paths"
  private const val EXTRA_RETRACT_HANDLED = "t3_retract_handled"
  private const val EXTRA_POST_ID = "t3_post_id"
  private const val WORKSPACE_TIME_PREFIX = "ws:"
  private const val DISMISSED_MEMBERS_PREFIX = "dismissedMembers:"
  private const val MAX_TRACKED_ALERTS = 64
  private const val PENDING_CONFLICT_RECHECK_MS = 250L

  private data class TrackedAlert(
    val tag: String,
    val id: Int,
    val postId: String,
    val group: String,
    val threadGroup: String?,
    val members: List<String>,
    val alertPath: String?,
    val paths: List<String>,
    val retractHandled: Boolean,
  )

  private val trackedAlerts = LinkedHashMap<Pair<String, Int>, TrackedAlert>()
  private val pendingCancellations = LinkedHashMap<Pair<String, Int>, String>()
  private const val ACTIVITY_ID = 73001
  private const val MAX_MESSAGE_AGE_MS = 10 * 60 * 1000L
  private const val RUNNING_LIFETIME_MS = 2 * 60 * 60 * 1000L
  private const val MAX_LIFETIME_MS = 24 * 60 * 60 * 1000L

  @Synchronized
  fun configure(
    context: Context,
    deviceId: String,
    userId: String,
    scheme: String,
    ongoingEnabled: Boolean
  ) {
    val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    // JS identity is empty on a cold start. Compare the durable identity here
    // so reopening preserves cards, dismissal and replay history for this user.
    if (prefs.getString("userId", null) != userId ||
      prefs.getString("deviceId", null) != deviceId
    ) {
      clear(context)
    }
    val wasEnabled = prefs.getBoolean("ongoing", false)
    prefs.edit().putString(
      "deviceId",
      deviceId
    ).putString("userId", userId).putString("scheme", scheme)
      .putBoolean("enabled", true).putBoolean("ongoing", ongoingEnabled).apply()
    if (ongoingEnabled && !wasEnabled) prefs.edit().putBoolean("dismissed", false).apply()
    if (!ongoingEnabled) cancelActivity(context)
    ensureResumeObserver(context)
    channels(context)
  }

  @Synchronized
  fun clear(context: Context) {
    cancelActivity(context)
    trackedAlerts.clear()
    pendingCancellations.clear()
    context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit().clear().apply()
    val manager = manager(context)
    manager.activeNotifications.filter {
      it.tag == ACTIVITY_TAG || it.tag == ALERT_TAG ||
        it.tag?.startsWith(ALERT_THREAD_TAG) == true ||
        it.tag?.startsWith("$ALERT_TAG-summary:") == true
    }
      .forEach { manager.cancel(it.tag, it.id) }
  }

  @Volatile private var threadOnScreen: String? = null
  @Volatile private var appContext: Context? = null
  private val resumeObserverInstalled = AtomicBoolean(false)

  private fun ensureResumeObserver(context: Context) {
    appContext = context.applicationContext
    if (!resumeObserverInstalled.compareAndSet(false, true)) return
    val attach = {
      runCatching {
        ProcessLifecycleOwner.get().lifecycle.addObserver(
          LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) {
              onAppResumed()
            }
          }
        )
      }
    }
    if (Looper.myLooper() == Looper.getMainLooper()) {
      attach()
    } else {
      Handler(Looper.getMainLooper()).post { attach() }
    }
  }

  @Synchronized
  private fun onAppResumed() {
    val context = appContext ?: return
    val path = threadOnScreen ?: return
    cancelAlertsForPath(context, path)
  }

  @Synchronized
  @JvmOverloads
  fun setThreadOnScreen(path: String?, context: Context? = null) {
    threadOnScreen = path
    if (context != null) {
      ensureResumeObserver(context)
      if (path != null) {
        cancelAlertsForPath(context, path)
      }
    }
  }

  @Synchronized
  fun dismiss(context: Context) {
    context.getSharedPreferences(
      STORE,
      Context.MODE_PRIVATE
    ).edit().putBoolean("dismissed", true).apply()
    cancelActivity(context)
  }

  @Synchronized
  fun expire(context: Context, now: Long = System.currentTimeMillis()) {
    val expiresAt = context.getSharedPreferences(
      STORE,
      Context.MODE_PRIVATE
    ).getLong("expiresAt", 0)
    // An already-dispatched alarm must not remove a newer run's card.
    if (expiresAt > 0 && expiresAt <= now) cancelActivity(context)
  }

  @Synchronized
  fun receive(context: Context, data: Map<String, String>) {
    val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    val updatedAt = data["updated_at"]?.toLongOrNull() ?: return
    val deviceId = prefs.getString("deviceId", null)
    val userId = prefs.getString("userId", null)
    val registered = prefs.getBoolean("enabled", false) &&
      deviceId != null && userId != null &&
      data["device_id"] == deviceId &&
      data["user_hash"] == userHash(userId, deviceId)
    val fresh = System.currentTimeMillis() - updatedAt in -MAX_MESSAGE_AGE_MS..MAX_MESSAGE_AGE_MS
    if (registered && fresh && NotificationManagerCompat.from(context).areNotificationsEnabled()) {
      channels(context)
      val scheme = prefs.getString("scheme", "t3code") ?: "t3code"
      val alerted = showAlert(context, prefs, scheme, data)
      data["dismiss_thread_group"]?.takeIf { it.isNotBlank() }?.let { dismissGroup ->
        if (advanceDismissal(prefs, dismissGroup, updatedAt)) {
          cancelAlertsForThreadGroup(context, prefs, dismissGroup)
        }
      }
      updateActivity(context, prefs, data, updatedAt, alerted)
    }
  }

  // The relay sends this hash instead of the account id, which FCM would see.
  private fun userHash(userId: String, deviceId: String): String =
    MessageDigest.getInstance("SHA-256").digest("$userId:$deviceId".toByteArray())
      .joinToString("") { "%02x".format(it) }

  private fun showAlert(
    context: Context,
    prefs: SharedPreferences,
    scheme: String,
    data: Map<String, String>
  ): Boolean {
    // Queue retries carry the same alert id. Keep a bounded history even when
    // notification A is retried after notification B has already arrived.
    val alertId = data["alert_id"]
    val seen = prefs.getString("seenAlertsOrdered", null)?.split('\n')
      ?: prefs.getStringSet("seenAlerts", emptySet()).orEmpty().toList()
    if (alertId != null && alertId !in seen) {
      // Consume suppressed alerts so retries cannot resurface them later.
      val resumed = ProcessLifecycleOwner.get().lifecycle.currentState.isAtLeast(
        Lifecycle.State.RESUMED
      )
      val visibleThread = threadOnScreen
      val onScreen = resumed && visibleThread != null && data["alert_path"] == visibleThread
      val preHandledMembers = acceptAlert(prefs, data)
      val members = data["alert_thread_groups"]?.lines()?.filter { it.isNotBlank() }.orEmpty()
      val paths = data["alert_paths"]?.lines()?.filter { it.isNotBlank() }.orEmpty()
      val visibleAggregateMember =
        if (resumed && visibleThread != null && data["retract_handled"] == "true") {
          val index = paths.indexOf(visibleThread)
          if (index in members.indices) members[index] else null
        } else {
          null
        }
      val effectivePreHandled =
        if (preHandledMembers != null && visibleAggregateMember != null) {
          preHandledMembers + visibleAggregateMember
        } else {
          preHandledMembers
        }
      val allMembersHandled =
        effectivePreHandled != null &&
          members.isNotEmpty() &&
          members.all { it in effectivePreHandled }
      val posted = !onScreen && effectivePreHandled != null && !allMembersHandled
      if (onScreen) {
        if (data["retract_handled"] == "true") {
          data["alert_path"]?.takeIf { it.isNotBlank() }?.let { cancelAlertsForPath(context, it) }
        }
      } else if (posted && effectivePreHandled != null) {
        postAlert(context, prefs, scheme, data, alertId, effectivePreHandled)
      }
      prefs.edit().remove("seenAlerts").putString(
        "seenAlertsOrdered",
        (seen.takeLast(63) + alertId).joinToString("\n")
      ).apply()
      // Android drops posts to a blocked channel, so that alert shows nothing.
      return posted && (
        Build.VERSION.SDK_INT < 26 ||
          manager(context).getNotificationChannel(ALERT_CHANNEL)?.importance !=
          NotificationManager.IMPORTANCE_NONE
        )
    }
    return false
  }

  private fun postAlert(
    context: Context,
    prefs: SharedPreferences,
    scheme: String,
    data: Map<String, String>,
    alertId: String,
    preHandledMembers: Set<String> = emptySet()
  ) {
    val title = data["alert_title"].orEmpty().take(120)
    // Grouped alerts list up to five 120-character thread titles.
    val body = data["alert_body"].orEmpty().take(608)
    val threadGroup = data["alert_group"]?.takeIf { it.isNotBlank() }
    val threadGroups = data["alert_thread_groups"]?.takeIf { it.isNotBlank() }
    val workspaceGroup = data["alert_workspace_group"]?.takeIf { it.isNotBlank() }
    val collapseKey = workspaceGroup ?: threadGroup
    // alert_id is unique per turn; keying on the workspace (or thread fallback) makes its next
    // alert replace this one. The tag carries the whole key, since distinct keys can share a hash.
    val tag = collapseKey?.let { "$ALERT_THREAD_TAG$it" } ?: ALERT_TAG
    val id = if (collapseKey != null) 0 else alertId.hashCode()
    val group = collapseKey ?: ALERT_TAG
    val extras = Bundle().apply {
      threadGroup?.let { putString(EXTRA_THREAD_GROUP, it) }
      threadGroups?.let { putString(EXTRA_THREAD_GROUPS, it) }
      data["alert_path"]?.takeIf { it.isNotBlank() }?.let { putString(EXTRA_ALERT_PATH, it) }
      data["alert_paths"]?.takeIf { it.isNotBlank() }?.let { putString(EXTRA_ALERT_PATHS, it) }
      putBoolean(EXTRA_RETRACT_HANDLED, data["retract_handled"] == "true")
      putString(EXTRA_POST_ID, alertId)
    }
    val notification = base(context, ALERT_CHANNEL)
      .setContentTitle(title).setContentText(body)
      .setStyle(NotificationCompat.BigTextStyle().bigText(body))
      .setAutoCancel(true)
      .setGroup(group)
      .addExtras(extras)
      .setContentIntent(
        contentIntent(context, scheme, data["alert_path"], (collapseKey ?: alertId).hashCode()),
      )
      .build()
    if (preHandledMembers.isEmpty()) {
      prefs.edit().remove("$DISMISSED_MEMBERS_PREFIX$tag:$id").apply()
    } else {
      prefs.edit().putStringSet("$DISMISSED_MEMBERS_PREFIX$tag:$id", preHandledMembers).apply()
    }
    pendingCancellations.remove(tag to id)
    trackAlert(
      TrackedAlert(
        tag = tag,
        id = id,
        postId = alertId,
        group = group,
        threadGroup = threadGroup,
        members = threadGroups?.lines()?.filter { it.isNotBlank() }.orEmpty(),
        alertPath = data["alert_path"]?.takeIf { it.isNotBlank() },
        paths = data["alert_paths"]?.lines()?.filter { it.isNotBlank() }.orEmpty(),
        retractHandled = data["retract_handled"] == "true",
      )
    )
    manager(context).notify(tag, id, notification)
    if (workspaceGroup != null && threadGroup != null && workspaceGroup != threadGroup) {
      val legacyTag = "$ALERT_THREAD_TAG$threadGroup"
      trackedAlerts.remove(legacyTag to 0)
      pendingCancellations.remove(legacyTag to 0)
      manager(context).cancel(legacyTag, 0)
    }
    postGroupSummary(context, scheme, group, data)
  }

  private fun readAlertTimes(prefs: SharedPreferences): Map<String, Long> =
    prefs.getString("threadAlertTimes", null)?.lines().orEmpty()
      .mapNotNull { line ->
        val parts = line.split('\t', limit = 2)
        parts.getOrNull(1)?.let { key -> parts[0].toLongOrNull()?.let { key to it } }
      }
      .toMap()

  private fun writeAlertTimes(prefs: SharedPreferences, times: Map<String, Long>) {
    val kept = times.entries.toList().takeLast(64).map { "${it.value}\t${it.key}" }
    prefs.edit().putString("threadAlertTimes", kept.joinToString("\n")).apply()
  }

  // updated_at is when the relay read the thread's current state, so unlike the turn's own
  // time it never moves backward: a push stamped earlier than the thread's or workspace's last
  // alert/dismissal is late. Returns already-handled member thread groups when accepted, or null
  // when the alert is completely stale.
  private fun acceptAlert(prefs: SharedPreferences, data: Map<String, String>): Set<String>? {
    val group = data["alert_group"]?.takeIf { it.isNotBlank() }
    val members = data["alert_thread_groups"]?.lines()?.filter { it.isNotBlank() }.orEmpty()
    val workspaceKey = data["alert_workspace_group"]?.takeIf { it.isNotBlank() }
      ?.let { "$WORKSPACE_TIME_PREFIX$it" }
    val at = data["updated_at"]?.toLongOrNull()
    if ((group == null && members.isEmpty() && workspaceKey == null) || at == null) {
      return emptySet()
    }
    val times = readAlertTimes(prefs)
    val lateThread = group != null && at < (times[group] ?: Long.MIN_VALUE)
    val lateWorkspace = workspaceKey != null && at < (times[workspaceKey] ?: Long.MIN_VALUE)
    if (lateThread || lateWorkspace) return null
    val staleMembers = members.filter { at < (times[it] ?: Long.MIN_VALUE) }.toSet()
    val freshMembers = members.filter { it !in staleMembers }
    if (members.isNotEmpty() && freshMembers.isEmpty()) return null
    val next = times.toMutableMap()
    if (group != null) {
      next.remove(group)
      next[group] = at
    }
    for (member in freshMembers) {
      next.remove(member)
      next[member] = at
    }
    if (workspaceKey != null) {
      next.remove(workspaceKey)
      next[workspaceKey] = at
    }
    writeAlertTimes(prefs, next)
    return staleMembers
  }

  private fun advanceDismissal(
    prefs: SharedPreferences,
    dismissGroup: String,
    updatedAt: Long
  ): Boolean {
    val times = readAlertTimes(prefs)
    if (updatedAt < (times[dismissGroup] ?: Long.MIN_VALUE)) return false
    val next = times.toMutableMap()
    next.remove(dismissGroup)
    next[dismissGroup] = updatedAt
    writeAlertTimes(prefs, next)
    return true
  }

  private fun postGroupSummary(
    context: Context,
    scheme: String,
    group: String,
    data: Map<String, String>
  ) {
    val children = activeSummaryChildren(manager(context), group)
    if (children.size <= 1) return
    val style = NotificationCompat.InboxStyle()
    children.forEach {
      style.addLine(it.notification.extras.getCharSequence(android.app.Notification.EXTRA_TEXT))
    }
    val summary = base(context, ALERT_CHANNEL)
      .setContentTitle(data["alert_title"].orEmpty().take(120))
      .setContentText(data["alert_body"].orEmpty().take(608))
      .setStyle(style)
      .setGroup(group)
      .setGroupSummary(true)
      .setSilent(true)
      .setAutoCancel(true)
      .setContentIntent(contentIntent(context, scheme, data["alert_path"], 0))
      .build()
    manager(context).notify("$ALERT_TAG-summary:$group", 0, summary)
  }

  /**
   * Renders a relay-shaped payload without the registration, freshness and
   * foreground checks, for the showcase capture's staged notifications.
   */
  @Synchronized
  fun showcase(context: Context, scheme: String, data: Map<String, String>) {
    channels(context)
    data["alert_id"]?.let {
      postAlert(
        context,
        context.getSharedPreferences(STORE, Context.MODE_PRIVATE),
        scheme,
        data,
        it
      )
    }
    showActivity(context, scheme, data, data["active"] == "true", RUNNING_LIFETIME_MS)
  }

  private fun updateActivity(
    context: Context,
    prefs: SharedPreferences,
    data: Map<String, String>,
    updatedAt: Long,
    alerted: Boolean
  ) {
    val terminal = singleTerminal(data)
    // Only a one-row card on the alert's own thread is known to show nothing more
    // than the alert. Grouped alerts and cards with other rows stay visible.
    val covered = terminal?.takeIf { alerted && data["alert_path"] == data["activity_path"] }
    if (covered != null) coverTerminal(prefs, covered, updatedAt)
    if (updatedAt < prefs.getLong("lastUpdate", 0)) {
      // A newer replay of this same finish may already show the card.
      if (isCovered(prefs, prefs.getString("lastTerminal", null))) cancelActivity(context)
      return
    }
    prefs.edit().putLong("lastUpdate", updatedAt).putString("lastTerminal", terminal).apply()
    val active = data["active"] == "true"
    // Use absolute state expiry: a replay must not extend a finished card or
    // make an abandoned host look active indefinitely. Older relays omit it.
    val expiresAt = data["activity_expires_at"]?.toLongOrNull()
      ?: if (active) updatedAt + RUNNING_LIFETIME_MS else 0L
    val remainingMs = (expiresAt - System.currentTimeMillis()).coerceAtMost(MAX_LIFETIME_MS)
    val wasActive = prefs.getBoolean("lastActive", false)
    prefs.edit().putBoolean("lastActive", active).apply()
    if (remainingMs <= 0 || !prefs.getBoolean("ongoing", false)) {
      cancelActivity(context)
      prefs.edit().putBoolean("dismissed", false).apply()
      return
    }
    // Dismissing a run includes its finished card. A new run, or toggling
    // activity off/on, arms it again; terminal replays stay dismissed.
    if (active && !wasActive) prefs.edit().putBoolean("dismissed", false).apply()
    if (prefs.getBoolean("dismissed", false) || isCovered(prefs, terminal)) {
      cancelActivity(context)
    } else {
      val scheme = prefs.getString("scheme", "t3code") ?: "t3code"
      showActivity(context, scheme, data, active, remainingMs)
    }
  }

  /** Identifies a finished one-thread card by its path, phase and absolute expiry. */
  private fun singleTerminal(data: Map<String, String>): String? {
    val phase = data["activity_phase"]
    val finished = phase == "completed" || phase == "failed"
    val single = data.containsKey("activity_line_0") && !data.containsKey("activity_line_1")
    val expiresAt = data["activity_expires_at"]
    return "${data["activity_path"]}\n$phase\n$expiresAt"
      .takeIf { finished && single && expiresAt != null }
  }

  private fun isCovered(prefs: SharedPreferences, terminal: String?) =
    terminal != null && terminal == prefs.getString("coveredTerminal", null)

  private fun coverTerminal(prefs: SharedPreferences, terminal: String?, updatedAt: Long) {
    if (updatedAt >= prefs.getLong("lastUpdate", 0) ||
      prefs.getString("lastTerminal", null) == terminal
    ) {
      prefs.edit().putString("coveredTerminal", terminal).apply()
    }
  }

  private fun showActivity(
    context: Context,
    scheme: String,
    data: Map<String, String>,
    active: Boolean,
    remainingMs: Long
  ) {
    val dismissIntent = PendingIntent.getBroadcast(
      context,
      ACTIVITY_ID,
      Intent(context, AgentActivityDismissReceiver::class.java),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
    val presentation = ActivityPresentation(data, active)
    val openThread = contentIntent(context, scheme, data["activity_path"], ACTIVITY_ID)
    // Retained results still need Android's ongoing flag to remain promoted.
    val ongoing = active || Build.VERSION.SDK_INT >= 36
    val builder = base(context, ACTIVITY_CHANNEL)
      .setOngoing(ongoing).setOnlyAlertOnce(true).setSilent(true)
      .setTimeoutAfter(remainingMs)
      // Live Updates must remain uncolorized to qualify for promotion.
      .setColorized(false)
      .setRequestPromotedOngoing(ongoing)
      .setShortCriticalText(if (ongoing) presentation.chip else null)
      .setContentIntent(openThread)
      .setDeleteIntent(dismissIntent)
    presentation.applyTo(builder, context)
    val action = presentation.action
    if (action != null && openThread != null) builder.addAction(0, action, openThread)
    if (ongoing) builder.addAction(0, "Dismiss", dismissIntent)
    manager(context).notify(ACTIVITY_TAG, ACTIVITY_ID, builder.build())
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      // Notification timeouts were added in API 26. One inexact alarm also
      // expires cards on Android 7, including when the app process has exited.
      // No exact-alarm permission, foreground service or periodic work needed.
      val expiresAt = System.currentTimeMillis() + remainingMs
      context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit()
        .putLong("expiresAt", expiresAt).apply()
      context.getSystemService(
        AlarmManager::class.java
      ).setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, expiresAt, expiryIntent(context))
    }
  }

  private fun expiryIntent(context: Context): PendingIntent = PendingIntent.getBroadcast(
    context,
    ACTIVITY_ID,
    Intent(context, AgentActivityExpiryReceiver::class.java),
    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
  )

  private fun cancelActivity(context: Context) {
    manager(context).cancel(ACTIVITY_TAG, ACTIVITY_ID)
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      context.getSystemService(AlarmManager::class.java).cancel(expiryIntent(context))
      context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit().remove("expiresAt").apply()
    }
  }

  private data class AlertCandidate(
    val alert: TrackedAlert,
    val unconfirmedConflict: Boolean,
  )

  private fun trackAlert(alert: TrackedAlert) {
    val key = alert.tag to alert.id
    trackedAlerts.remove(key)
    trackedAlerts[key] = alert
    while (trackedAlerts.size > MAX_TRACKED_ALERTS) {
      val oldest = trackedAlerts.entries.iterator().next().key
      trackedAlerts.remove(oldest)
    }
  }

  private fun recordPendingCancellation(key: Pair<String, Int>, postId: String) {
    pendingCancellations.remove(key)
    pendingCancellations[key] = postId
    while (pendingCancellations.size > MAX_TRACKED_ALERTS) {
      val oldest = pendingCancellations.entries.iterator().next().key
      pendingCancellations.remove(oldest)
    }
  }

  private fun prunePendingCancellations(manager: NotificationManager) {
    if (pendingCancellations.isEmpty()) return
    val activePostIds = manager.activeNotifications
      .mapNotNull { sbn ->
        val tag = sbn.tag ?: return@mapNotNull null
        (tag to sbn.id) to (sbn.notification.extras.getString(EXTRA_POST_ID) ?: "")
      }
      .toMap()
    val iterator = pendingCancellations.entries.iterator()
    while (iterator.hasNext()) {
      val (key, cancelledPostId) = iterator.next()
      val activePostId = activePostIds[key]
      if (activePostId == null || activePostId != cancelledPostId) {
        iterator.remove()
      }
    }
  }

  private fun activeSummaryChildren(
    manager: NotificationManager,
    group: String
  ) = run {
    prunePendingCancellations(manager)
    manager.activeNotifications.filter { sbn ->
      if (sbn.tag != ALERT_TAG || sbn.notification.group != group) return@filter false
      val postId = sbn.notification.extras.getString(EXTRA_POST_ID) ?: ""
      pendingCancellations[ALERT_TAG to sbn.id] != postId
    }
  }

  private fun alertCandidates(manager: NotificationManager): List<AlertCandidate> {
    prunePendingCancellations(manager)
    val activeByKey = LinkedHashMap<Pair<String, Int>, TrackedAlert>()
    manager.activeNotifications
      .filter { it.tag == ALERT_TAG || it.tag?.startsWith(ALERT_THREAD_TAG) == true }
      .forEach { sbn ->
        val tag = sbn.tag ?: return@forEach
        val extras = sbn.notification.extras
        val postId = extras.getString(EXTRA_POST_ID) ?: ""
        if (pendingCancellations[tag to sbn.id] == postId) return@forEach
        activeByKey[tag to sbn.id] = TrackedAlert(
          tag = tag,
          id = sbn.id,
          postId = postId,
          group = sbn.notification.group ?: ALERT_TAG,
          threadGroup = extras.getString(EXTRA_THREAD_GROUP),
          members = extras.getString(EXTRA_THREAD_GROUPS)?.lines()?.filter { it.isNotBlank() }.orEmpty(),
          alertPath = extras.getString(EXTRA_ALERT_PATH),
          paths = extras.getString(EXTRA_ALERT_PATHS)?.lines()?.filter { it.isNotBlank() }.orEmpty(),
          retractHandled = extras.getBoolean(EXTRA_RETRACT_HANDLED, false),
        )
      }
    val results = mutableListOf<AlertCandidate>()
    activeByKey.values.forEach { results.add(AlertCandidate(it, unconfirmedConflict = false)) }
    val trackedIterator = trackedAlerts.entries.iterator()
    while (trackedIterator.hasNext()) {
      val (key, tracked) = trackedIterator.next()
      val active = activeByKey[key]
      if (active == null) {
        if (pendingCancellations[key] != tracked.postId) {
          results.add(AlertCandidate(tracked, unconfirmedConflict = false))
        }
      } else if (active.postId == tracked.postId) {
        trackedIterator.remove()
      } else {
        // Active notification holds a different post; keep tracked as unconfirmed so retracting
        // the pending replacement does not cancel the delivered alert in this slot.
        results.add(AlertCandidate(tracked, unconfirmedConflict = true))
      }
    }
    return results
  }

  private fun scheduleConflictCancelCheck(
    context: Context,
    tag: String,
    id: Int,
    expectedPostId: String,
    group: String
  ) {
    val appCtx = context.applicationContext
    Handler(Looper.getMainLooper()).postDelayed(
      { cancelIfPostConfirmed(appCtx, tag, id, expectedPostId, group) },
      PENDING_CONFLICT_RECHECK_MS,
    )
  }

  @Synchronized
  private fun cancelIfPostConfirmed(
    context: Context,
    tag: String,
    id: Int,
    expectedPostId: String,
    group: String
  ) {
    val manager = manager(context)
    val confirmed = manager.activeNotifications.any {
      it.tag == tag &&
        it.id == id &&
        (it.notification.extras.getString(EXTRA_POST_ID) ?: "") == expectedPostId
    }
    if (!confirmed) return
    val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    prefs.edit().remove("$DISMISSED_MEMBERS_PREFIX$tag:$id").apply()
    val key = tag to id
    if (trackedAlerts[key]?.postId == expectedPostId) trackedAlerts.remove(key)
    recordPendingCancellation(key, expectedPostId)
    manager.cancel(tag, id)
    reconcileGroupSummary(context, prefs, group)
  }

  private fun reconcileGroupSummary(
    context: Context,
    prefs: SharedPreferences,
    group: String
  ) {
    val manager = manager(context)
    val summaryTag = "$ALERT_TAG-summary:$group"
    val remaining = activeSummaryChildren(manager, group)
    if (remaining.isEmpty()) {
      manager.cancel(summaryTag, 0)
      return
    }
    val hasSummary = manager.activeNotifications.any { it.tag == summaryTag && it.id == 0 }
    if (remaining.size == 1 && !hasSummary) return
    // Keep and refresh an active summary while any unhandled child remains, because canceling
    // an active summary on Android 14 also cancels its remaining child notification.
    val style = NotificationCompat.InboxStyle()
    remaining.forEach {
      style.addLine(it.notification.extras.getCharSequence(android.app.Notification.EXTRA_TEXT))
    }
    val latest = remaining.last().notification.extras
    val scheme = prefs.getString("scheme", "t3code") ?: "t3code"
    val summary = base(context, ALERT_CHANNEL)
      .setContentTitle(latest.getCharSequence(android.app.Notification.EXTRA_TITLE)?.toString().orEmpty().take(120))
      .setContentText(latest.getCharSequence(android.app.Notification.EXTRA_TEXT)?.toString().orEmpty().take(608))
      .setStyle(style)
      .setGroup(group)
      .setGroupSummary(true)
      .setSilent(true)
      .setAutoCancel(true)
      .setContentIntent(contentIntent(context, scheme, latest.getString(EXTRA_ALERT_PATH), 0))
      .build()
    manager.notify(summaryTag, 0, summary)
  }

  private fun cancelCandidate(
    context: Context,
    prefs: SharedPreferences,
    manager: NotificationManager,
    candidate: AlertCandidate,
    cancelledGroups: MutableSet<String>
  ) {
    val alert = candidate.alert
    val key = alert.tag to alert.id
    if (candidate.unconfirmedConflict) {
      if (trackedAlerts[key]?.postId == alert.postId) trackedAlerts.remove(key)
      scheduleConflictCancelCheck(context, alert.tag, alert.id, alert.postId, alert.group)
      return
    }
    prefs.edit().remove("$DISMISSED_MEMBERS_PREFIX${alert.tag}:${alert.id}").apply()
    if (trackedAlerts[key]?.postId == alert.postId) trackedAlerts.remove(key)
    recordPendingCancellation(key, alert.postId)
    manager.cancel(alert.tag, alert.id)
    cancelledGroups.add(alert.group)
  }

  private fun cancelAlertsForThreadGroup(
    context: Context,
    prefs: SharedPreferences,
    threadGroup: String
  ) {
    val manager = manager(context)
    val cancelledGroups = mutableSetOf<String>()
    alertCandidates(manager).forEach { candidate ->
      val alert = candidate.alert
      val singleMatch =
        alert.threadGroup == threadGroup ||
          alert.tag == "$ALERT_THREAD_TAG$threadGroup"
      if (singleMatch) {
        cancelCandidate(context, prefs, manager, candidate, cancelledGroups)
        return@forEach
      }
      if (threadGroup in alert.members) {
        val prefKey = "$DISMISSED_MEMBERS_PREFIX${alert.tag}:${alert.id}"
        val handled = prefs.getStringSet(prefKey, emptySet()).orEmpty() + threadGroup
        if (alert.members.all { it in handled }) {
          cancelCandidate(context, prefs, manager, candidate, cancelledGroups)
        } else {
          prefs.edit().putStringSet(prefKey, handled).apply()
        }
      }
    }
    cancelledGroups.forEach { group ->
      reconcileGroupSummary(context, prefs, group)
    }
  }

  private fun cancelAlertsForPath(context: Context, path: String) {
    val manager = manager(context)
    val prefs = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
    val cancelledGroups = mutableSetOf<String>()
    alertCandidates(manager)
      .filter { it.alert.retractHandled }
      .forEach { candidate ->
        val alert = candidate.alert
        if (alert.alertPath == path) {
          cancelCandidate(context, prefs, manager, candidate, cancelledGroups)
          return@forEach
        }
        val index = alert.paths.indexOf(path)
        if (index in alert.members.indices) {
          val member = alert.members[index]
          val prefKey = "$DISMISSED_MEMBERS_PREFIX${alert.tag}:${alert.id}"
          val handled = prefs.getStringSet(prefKey, emptySet()).orEmpty() + member
          if (alert.members.all { it in handled }) {
            cancelCandidate(context, prefs, manager, candidate, cancelledGroups)
          } else {
            prefs.edit().putStringSet(prefKey, handled).apply()
          }
        }
      }
    cancelledGroups.forEach { group ->
      reconcileGroupSummary(context, prefs, group)
    }
  }

  private fun manager(context: Context) = context.getSystemService(NotificationManager::class.java)

  private fun channels(context: Context) {
    if (Build.VERSION.SDK_INT >= 26) {
      manager(context).createNotificationChannels(
        listOf(
          NotificationChannel(ALERT_CHANNEL, "Agent alerts", NotificationManager.IMPORTANCE_HIGH),
          NotificationChannel(
            ACTIVITY_CHANNEL,
            "Ongoing agent activity",
            NotificationManager.IMPORTANCE_LOW
          ),
        )
      )
    }
  }

  private fun base(context: Context, channel: String): NotificationCompat.Builder =
    NotificationCompat.Builder(context, channel)
      .setPriority(
        if (channel ==
          ALERT_CHANNEL
        ) {
          NotificationCompat.PRIORITY_HIGH
        } else {
          NotificationCompat.PRIORITY_LOW
        }
      )
      .setDefaults(if (channel == ALERT_CHANNEL) Notification.DEFAULT_ALL else 0)
      .setSmallIcon(R.drawable.agent_activity_mark)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setShowWhen(false)

  private fun contentIntent(
    context: Context,
    scheme: String,
    path: String?,
    id: Int
  ): PendingIntent? {
    val threadPath = path?.takeIf { it.startsWith("/threads/") }
    val route = threadPath?.takeUnless { it.contains('?') || it.contains('#') } ?: "/"
    val intent = context.packageManager.getLaunchIntentForPackage(context.packageName)
      ?: return null
    intent.setAction(Intent.ACTION_VIEW).setData(Uri.parse("$scheme:/$route"))
      .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    return PendingIntent.getActivity(
      context,
      id,
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )
  }
}
