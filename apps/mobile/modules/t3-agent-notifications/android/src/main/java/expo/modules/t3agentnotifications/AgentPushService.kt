package expo.modules.t3agentnotifications

import android.content.Context
import org.json.JSONException
import org.json.JSONObject
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

/** Receives UnifiedPush events (one instance per T3 environment), with or without a JS bridge. */
class AgentPushService : PushService() {
  override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
    val keys = endpoint.pubKeySet
    if (keys == null) {
      // T3 servers only send RFC 8291 encrypted pushes, which need these keys.
      UnifiedPushEndpoints.emit(
        "onUnifiedPushRegistrationFailed",
        mapOf("instance" to instance, "reason" to "MISSING_KEYS")
      )
      return
    }
    UnifiedPushEndpoints.save(this, instance, endpoint.url, keys.pubKey, keys.auth)
  }

  override fun onMessage(message: PushMessage, instance: String) {
    // Only a holder of this device's auth secret can produce a decryptable message.
    if (!message.decrypted) return
    val json = try {
      JSONObject(String(message.content, Charsets.UTF_8))
    } catch (_: JSONException) {
      return
    }
    val data = json.keys().asSequence()
      .mapNotNull { key -> (json.opt(key) as? String)?.let { key to it } }
      .toMap()
    if (data["t3_kind"] == "agent_activity") {
      AgentNotifications.receive(this, data, trusted = true)
    }
  }

  override fun onRegistrationFailed(reason: FailedReason, instance: String) {
    UnifiedPushEndpoints.emit(
      "onUnifiedPushRegistrationFailed",
      mapOf("instance" to instance, "reason" to reason.name)
    )
  }

  override fun onUnregistered(instance: String) {
    UnifiedPushEndpoints.remove(this, instance)
    UnifiedPushEndpoints.emit("onUnifiedPushUnregistered", mapOf("instance" to instance))
  }
}

/** Endpoints outlive the JS bridge: the service may run while the app is closed. */
object UnifiedPushEndpoints {
  private const val STORE = "t3-unified-push-endpoints"

  /** Set by the module while it is alive. */
  @Volatile var listener: ((String, Map<String, Any?>) -> Unit)? = null

  fun emit(event: String, body: Map<String, Any?>) {
    listener?.invoke(event, body)
  }

  fun save(context: Context, instance: String, url: String, p256dh: String, auth: String) {
    val endpoint = mapOf("endpoint" to url, "p256dh" to p256dh, "auth" to auth)
    prefs(context).edit().putString(instance, JSONObject(endpoint).toString()).apply()
    emit("onUnifiedPushEndpoint", endpoint + ("instance" to instance))
  }

  fun get(context: Context, instance: String): Map<String, String>? {
    val stored = prefs(context).getString(instance, null) ?: return null
    return try {
      val json = JSONObject(stored)
      listOf("endpoint", "p256dh", "auth").associateWith { json.getString(it) }
    } catch (_: JSONException) {
      null
    }
  }

  fun instances(context: Context): List<String> = prefs(context).all.keys.toList()

  fun remove(context: Context, instance: String) {
    prefs(context).edit().remove(instance).apply()
  }

  private fun prefs(context: Context) = context.getSharedPreferences(STORE, Context.MODE_PRIVATE)
}
