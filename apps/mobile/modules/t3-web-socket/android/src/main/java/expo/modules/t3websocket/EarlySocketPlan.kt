package expo.modules.t3websocket

import android.util.Base64
import expo.modules.t3nativecontrols.T3DpopKeys
import java.net.URI
import java.security.MessageDigest
import org.json.JSONArray
import org.json.JSONObject

/** JavaScript renews a token 60 s before it expires, so one older than this would not be adopted. */
private const val MIN_TOKEN_LIFE_MS = 90_000L
private const val BASE64_URL = Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING

internal data class EarlySocketTarget(val url: String, val accessToken: String)

/**
 * Picks the sockets to open before JavaScript runs. The URLs are hints without a credential: the
 * token comes from the connection catalog.
 */
internal object EarlySocketPlan {
  /** [accountId] is the saved T3 Connect account, blank from the moment it signs out. */
  fun targets(
    urls: Collection<String>,
    catalog: JSONObject,
    accountId: String?,
    nowMs: Long
  ): List<EarlySocketTarget> {
    val disabled = catalog.optJSONArray("disabledEnvironmentIds") ?: JSONArray()
    val disabledIds = (0 until disabled.length()).map(disabled::optString)
    val lastRoutes = catalog.objects("lastConnectedRoutes").map {
      it.optString("environmentId") to it.optString("routeId")
    }
    val profiles = catalog.objects("profiles").filter {
      val environmentId = it.optString("environmentId")
      it.optString("_tag") == "BearerConnectionProfile" &&
        environmentId !in disabledIds &&
        (environmentId to it.optString("connectionId")) in lastRoutes
    }
    return urls.mapNotNull { url ->
      // Only TLS proves which machine answers. A LAN address can be another one's by now.
      val origin = tlsOrigin(url) ?: return@mapNotNull null
      profiles.filter { tlsOrigin(it.optString("wsBaseUrl")) == origin }
        .mapNotNull { credential(catalog, it, accountId) }
        .find { it.optLong("expiresAtEpochMs") - nowMs >= MIN_TOKEN_LIFE_MS }
        ?.let { EarlySocketTarget(url, it.getString("accessToken")) }
    }
  }

  /** The catalog drops an account's tokens only some time after the account itself is gone. */
  private fun credential(catalog: JSONObject, profile: JSONObject, accountId: String?) = when {
    profile.optString("authorization") == "t3-connect" -> {
      val environmentId = profile.optString("environmentId")
      catalog.objects("remoteDpopTokens").find {
        it.optString("environmentId") == environmentId &&
          !accountId.isNullOrEmpty() && it.optString("accountId") == accountId
      }
    }
    else -> {
      val id = credentialId(profile.optString("connectionId"))
      // A learned route does not say how the pairing it borrows from was made, or that it is gone.
      val owner = catalog.objects("profiles").find { it.optString("connectionId") == id }
      // The pairing names no account, so a switch is covered by clearing the saved URLs.
      val usable = owner != null &&
        (owner.optString("pairedOver") != "t3-connect" || !accountId.isNullOrEmpty())
      catalog.objects("credentials").find { it.optString("connectionId") == id }
        ?.optJSONObject("credential")
        ?.takeIf { usable && it.optString("_tag") == "DpopConnectionCredential" }
    }
  }

  /** `credentialConnectionId` of client-runtime: a learned route borrows a paired route's token. */
  private fun credentialId(routeId: String) =
    if (routeId.startsWith("learned:")) routeId.substringAfter("@", routeId) else routeId

  fun tlsOrigin(url: String): String? = runCatching { URI(url) }.getOrNull()
    ?.takeIf {
      "wss".equals(it.scheme, ignoreCase = true) && it.host != null && it.userInfo == null
    }
    ?.let { "${it.host.lowercase()}:${if (it.port == -1) 443 else it.port}" }

  /** The RFC 9449 proof that `DpopProof.createProof` of client-runtime makes for the upgrade. */
  fun proof(key: JSONObject, target: EarlySocketTarget, nowMs: Long, id: String): String {
    val jwk = JSONObject()
    for (name in listOf("kty", "crv", "x", "y")) jwk.put(name, key.getString(name))
    val header = JSONObject().put("typ", "dpop+jwt").put("alg", "ES256").put("jwk", jwk)
    val url = URI(target.url)
    val payload = JSONObject()
      .put("htm", "GET")
      .put("htu", "https://${url.rawAuthority}${url.rawPath}")
      .put("jti", id)
      .put("iat", nowMs / 1_000)
      .put(
        "ath",
        encode(MessageDigest.getInstance("SHA-256").digest(target.accessToken.toByteArray()))
      )
    val input = "${encode(header.toString().toByteArray())}.${encode(
      payload.toString().toByteArray()
    )}"
    val scalar = Base64.decode(key.getString("d"), BASE64_URL)
    return "$input.${encode(T3DpopKeys.sign(scalar, input.toByteArray()))}"
  }

  private fun encode(bytes: ByteArray) = Base64.encodeToString(bytes, BASE64_URL)

  private fun JSONObject.objects(name: String): List<JSONObject> {
    val values = optJSONArray(name) ?: return emptyList()
    return (0 until values.length()).mapNotNull(values::optJSONObject)
  }
}
