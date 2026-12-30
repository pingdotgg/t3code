package com.margelo.nitro.app.t3platform

import android.content.Context
import org.json.JSONObject
import java.io.File

private const val COUNT = "{count}"
internal const val AGENT_NOTIFICATION_LABELS_FILE = "agent-notification-labels.json"
private val STATUS_PREFIX = Regex("^(Connecting|Working|Approval|Input|Waiting|Done|Failed): ")
private val ACTIVE_AGENTS = Regex("^(\\d+) active agents?(?: · (\\d+) needs? attention)?$")
private val AGENTS_ALERT = Regex("^(\\d+) agents (finished|need attention)$")

/** Copy resolved by JS in the app's language, with English for missing labels. */
internal class AgentNotificationLabels private constructor(private val values: JSONObject) {
  fun text(key: String, fallback: String): String = values.optString(key).ifBlank { fallback }

  fun count(key: String, fallback: String, count: String): String =
    text(key, fallback).replace(COUNT, count)

  /** These keys end in the English text, which is what the relay sends. */
  fun status(english: String): String = text("status.$english", english)

  fun chip(english: String): String = text("chip.$english", english)

  fun action(english: String): String = text("action.$english", english)

  companion object {
    fun load(context: Context): AgentNotificationLabels = parse(
      runCatching { File(context.filesDir, AGENT_NOTIFICATION_LABELS_FILE).readText() }.getOrNull(),
    )

    private fun parse(json: String?) = AgentNotificationLabels(
      runCatching { JSONObject(json.orEmpty()) }.getOrDefault(JSONObject())
    )
  }
}

internal fun localizeStatusPrefixed(raw: String, labels: AgentNotificationLabels): String {
  val match = STATUS_PREFIX.find(raw) ?: return raw
  // The detail holds user text, so it goes in last.
  return labels.text("status.line", "{status}: {detail}")
    .replace("{status}", labels.status(match.groupValues[1]))
    .replace("{detail}", raw.substring(match.value.length))
}

internal fun localizeRelayActivityTitle(raw: String, labels: AgentNotificationLabels): String =
  when (raw) {
    "Agent work failed" -> labels.text("summary.workFailed", raw)
    "Agent work completed" -> labels.text("summary.workCompleted", raw)
    "Agent activity" -> labels.text("summary.agentActivity", raw)
    else -> ACTIVE_AGENTS.matchEntire(raw)?.let {
      val (active, attention) = it.destructured
      listOfNotNull(
        if (active == "1") {
          labels.text("summary.activeAgent", "1 active agent")
        } else {
          labels.count("summary.activeAgents", "$COUNT active agents", active)
        },
        when (attention) {
          "" -> null
          "1" -> labels.text("summary.needsAttention", "1 needs attention")
          else -> labels.count("summary.needAttention", "$COUNT need attention", attention)
        }
      ).joinToString(" · ")
    } ?: raw
  }

internal fun localizeAlertTitle(
  raw: String,
  multiThread: Boolean,
  labels: AgentNotificationLabels
): String {
  // A single-thread alert title is the user's thread title.
  val match = AGENTS_ALERT.matchEntire(raw)?.takeIf { multiThread } ?: return raw
  val (count, outcome) = match.destructured
  return if (outcome == "finished") {
    labels.count("summary.agentsFinished", "$COUNT agents finished", count)
  } else {
    labels.count("summary.agentsNeedAttention", "$COUNT agents need attention", count)
  }
}

internal fun localizeAlertBody(
  raw: String,
  multiThread: Boolean,
  labels: AgentNotificationLabels
): String = if (multiThread) raw else localizeStatusPrefixed(raw, labels)
