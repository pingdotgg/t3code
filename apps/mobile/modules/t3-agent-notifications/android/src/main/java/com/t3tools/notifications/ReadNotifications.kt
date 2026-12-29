package com.t3tools.notifications

import android.app.NotificationManager
import android.content.SharedPreferences
import org.json.JSONArray

object ReadNotifications {
  private const val READ_TIMES = "threadReadTimes"

  fun group(environmentId: String, threadId: String): String =
    JSONArray().put(environmentId).put(threadId).toString().replace("\\/", "/")

  private fun times(value: String?) = value?.lines().orEmpty().mapNotNull { line ->
    val parts = line.split('\t', limit = 2)
    parts.getOrNull(1)?.let { key -> parts[0].toLongOrNull()?.let { key to it } }
  }.toMap()

  private fun Map<String, Long>.allRead(reads: Map<String, Long>) =
    isNotEmpty() && all { (group, at) -> at <= (reads[group] ?: Long.MIN_VALUE) }

  fun covered(prefs: SharedPreferences, members: String?): Boolean =
    members != null && times(members).allRead(times(prefs.getString(READ_TIMES, null)))

  fun groups(manager: NotificationManager): Array<String> =
    manager.activeNotifications.flatMap {
      times(it.notification.extras.getString("alert_members")).keys
    }.toTypedArray()

  fun dismiss(
    manager: NotificationManager,
    prefs: SharedPreferences,
    group: String,
    through: Long,
    alertTag: String,
    oldest: Long
  ) {
    val reads = times(prefs.getString(READ_TIMES, null)).toMutableMap()
    if (through < (reads[group] ?: Long.MIN_VALUE)) return
    val alerts = manager.activeNotifications.associateWith {
      times(it.notification.extras.getString("alert_members"))
    }
    // A visible group can outlive the relay's delivery window.
    val active = alerts.values.flatMap { it.keys }.toSet()
    reads.entries.removeAll { (id, at) -> at < oldest && id !in active }
    reads[group] = through
    val encoded = reads.entries.joinToString("\n") { "${it.value}\t${it.key}" }
    prefs.edit().putString(READ_TIMES, encoded).apply()
    var grouped = alerts.keys.count { it.tag == alertTag }
    for ((alert, members) in alerts) {
      if (group !in members || !members.allRead(reads)) continue
      manager.cancel(alert.tag, alert.id)
      if (alert.tag == alertTag) {
        grouped--
        if (grouped == 0) manager.cancel("$alertTag-summary:$alertTag", 0)
      }
    }
  }
}
