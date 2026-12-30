package expo.modules.t3agentnotifications

import android.content.Context
import org.json.JSONObject

private const val COUNT = "{count}"
private val STATUS_PREFIX = Regex("^(Connecting|Working|Approval|Input|Waiting|Done|Failed): ")
private val ACTIVE_AGENTS = Regex("^(\\d+) active agents?(?: · (\\d+) needs? attention)?$")
private val AGENTS_FINISHED = Regex("^(\\d+) agents finished$")
private val AGENTS_NEED_ATTENTION = Regex("^(\\d+) agents need attention$")

/** Localized copy resolved by JS in the app's language, with English for missing labels. */
internal class AgentNotificationLabels private constructor(
  private val values: Map<String, String>
) {
  fun text(key: String, fallback: String): String =
    values[key]?.takeIf { it.isNotBlank() } ?: fallback

  fun count(key: String, fallback: String, count: String): String =
    text(key, fallback).replace(COUNT, count)

  /** These keys end in the English text, which is what the relay sends. */
  fun status(english: String): String = text("status.$english", english)

  fun chip(english: String): String = text("chip.$english", english)

  fun action(english: String): String = text("action.$english", english)

  companion object {
    private const val STORE = "t3-agent-notification-labels"
    private const val KEY = "labels"
    val Empty = AgentNotificationLabels(emptyMap())

    fun parse(json: String?): AgentNotificationLabels {
      if (json.isNullOrBlank()) return Empty
      val obj = runCatching { JSONObject(json) }.getOrNull() ?: return Empty
      val values = buildMap {
        val keys = obj.keys()
        while (keys.hasNext()) {
          val key = keys.next()
          val value = obj.optString(key, "").takeIf { it.isNotBlank() } ?: continue
          put(key, value)
        }
      }
      return AgentNotificationLabels(values)
    }

    fun load(context: Context): AgentNotificationLabels =
      parse(context.getSharedPreferences(STORE, Context.MODE_PRIVATE).getString(KEY, null))

    fun store(context: Context, json: String) {
      context.getSharedPreferences(STORE, Context.MODE_PRIVATE).edit().putString(KEY, json).apply()
    }
  }
}

internal fun localizeStatusPrefixed(raw: String, labels: AgentNotificationLabels): String {
  val match = STATUS_PREFIX.find(raw) ?: return raw
  // The detail holds user text, so it goes in last.
  return labels.text("status.line", "{status}: {detail}")
    .replace("{status}", labels.status(match.groupValues[1]))
    .replace("{detail}", raw.substring(match.value.length))
}

internal fun localizeRelayActivityTitle(raw: String, labels: AgentNotificationLabels): String {
  when (raw) {
    "Agent work failed" -> return labels.text("summary.workFailed", raw)
    "Agent work completed" -> return labels.text("summary.workCompleted", raw)
    "Agent activity" -> return labels.text("summary.agentActivity", raw)
  }
  val match = ACTIVE_AGENTS.matchEntire(raw) ?: return raw
  val activeCount = match.groupValues[1]
  val active = if (activeCount == "1") {
    labels.text("summary.activeAgent", "1 active agent")
  } else {
    labels.count("summary.activeAgents", "$COUNT active agents", activeCount)
  }
  val attentionCount = match.groupValues[2]
  if (attentionCount.isEmpty()) return active
  val attention = if (attentionCount == "1") {
    labels.text("summary.needsAttention", "1 needs attention")
  } else {
    labels.count("summary.needAttention", "$COUNT need attention", attentionCount)
  }
  return "$active · $attention"
}

internal fun localizeAlertTitle(
  raw: String,
  multiThread: Boolean,
  labels: AgentNotificationLabels
): String {
  // A single-thread alert title is the user's thread title.
  if (!multiThread) return raw
  AGENTS_NEED_ATTENTION.matchEntire(raw)?.let {
    return labels.count(
      "summary.agentsNeedAttention",
      "$COUNT agents need attention",
      it.groupValues[1]
    )
  }
  AGENTS_FINISHED.matchEntire(raw)?.let {
    return labels.count("summary.agentsFinished", "$COUNT agents finished", it.groupValues[1])
  }
  return raw
}

internal fun localizeAlertBody(
  raw: String,
  multiThread: Boolean,
  labels: AgentNotificationLabels
): String = if (multiThread) raw else localizeStatusPrefixed(raw, labels)
