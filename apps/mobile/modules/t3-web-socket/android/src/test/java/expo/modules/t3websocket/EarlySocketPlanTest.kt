package expo.modules.t3websocket

import android.util.Base64
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

private const val NOW = 1_700_000_000_000L
private const val URL = "wss://mac.tail1234.ts.net/ws?clientSurface=mobile&wsFrameParts=1"

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class EarlySocketPlanTest {
  private fun catalog(
    expiresAt: Long = NOW + 600_000,
    base: String = "wss://mac.tail1234.ts.net/"
  ) = JSONObject(
    """
    {
      "profiles": [
        {"_tag": "BearerConnectionProfile", "connectionId": "learned:env:https://mac.tail1234.ts.net@paired",
         "environmentId": "env", "wsBaseUrl": "$base"},
        {"_tag": "BearerConnectionProfile", "connectionId": "paired",
         "environmentId": "env", "wsBaseUrl": "ws://192.168.1.20:3773/"}
      ],
      "credentials": [{"connectionId": "paired",
        "credential": {"_tag": "DpopConnectionCredential", "accessToken": "paired-token", "expiresAtEpochMs": $expiresAt}}],
      "remoteDpopTokens": [{"environmentId": "env", "accountId": "me", "accessToken": "connect-token", "expiresAtEpochMs": $expiresAt}],
      "disabledEnvironmentIds": [],
      "lastConnectedRoutes": [
        {"environmentId": "env", "routeId": "learned:env:https://mac.tail1234.ts.net@paired"}
      ]
    }
    """
  )

  private fun tokens(catalog: JSONObject, url: String = URL, account: String? = "me") =
    EarlySocketPlan.targets(listOf(url), catalog, account, NOW).map { it.accessToken }

  @Test
  fun takesTheTokenOfTheRouteThatConnectedLast() {
    assertEquals(listOf("paired-token"), tokens(catalog()))
    val connect = catalog()
    connect.getJSONArray("profiles").getJSONObject(0).put("authorization", "t3-connect")
    assertEquals(listOf("connect-token"), tokens(connect))
    assertEquals(emptyList<String>(), tokens(catalog().apply { remove("lastConnectedRoutes") }))
  }

  /** Signing out blanks the saved account first. The catalog still holds its tokens for a while. */
  @Test
  fun leavesTheTokensOfAnAccountThatIsGone() {
    // The last one is a learned route that borrows the token of a pairing made over T3 Connect.
    for ((profile, name) in listOf(0 to "authorization", 1 to "pairedOver")) {
      val catalog = catalog()
      catalog.getJSONArray("profiles").getJSONObject(profile).put(name, "t3-connect")
      assertEquals(1, tokens(catalog).size)
      assertEquals(emptyList<String>(), tokens(catalog, account = ""))
      assertEquals(emptyList<String>(), tokens(catalog, account = null))
    }
    val switched = catalog()
    switched.getJSONArray("profiles").getJSONObject(0).put("authorization", "t3-connect")
    assertEquals(emptyList<String>(), tokens(switched, account = "someone-else"))
    val orphaned = catalog().apply { getJSONArray("profiles").remove(1) }
    assertEquals(emptyList<String>(), tokens(orphaned))
    // A machine paired directly belongs to no account.
    assertEquals(listOf("paired-token"), tokens(catalog(), account = ""))
  }

  @Test
  fun neverSendsATokenToAnUnverifiedOrDifferentHost() {
    val lan = "ws://192.168.1.20:3773/ws"
    assertEquals(emptyList<String>(), tokens(catalog(base = "ws://192.168.1.20:3773/"), lan))
    assertEquals(emptyList<String>(), tokens(catalog(), "wss://mac.tail1234.ts.net:8443/ws"))
    assertEquals(emptyList<String>(), tokens(catalog(), "wss://user@mac.tail1234.ts.net/ws"))
  }

  @Test
  fun skipsATokenThatIsGoneOrAboutToExpire() {
    assertEquals(emptyList<String>(), tokens(catalog(expiresAt = NOW + 89_000)))
    // What a sign-out, a removed machine and a machine that is turned off leave behind.
    assertEquals(emptyList<String>(), tokens(catalog().apply { remove("credentials") }))
    assertEquals(emptyList<String>(), tokens(catalog().apply { remove("profiles") }))
    val disabled = catalog().apply { getJSONArray("disabledEnvironmentIds").put("env") }
    assertEquals(emptyList<String>(), tokens(disabled))
  }

  @Test
  fun provesTheUpgradeWithoutLeakingThePrivateKey() {
    val scalar =
      Base64.encodeToString(
        ByteArray(32) { 1 },
        Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING
      )
    val key = JSONObject("""{"kty": "EC", "crv": "P-256", "x": "x", "y": "y", "d": "$scalar"}""")
    val proof = EarlySocketPlan.proof(key, EarlySocketTarget(URL, "token"), NOW, "proof-1")
    val (header, payload, signature) = proof.split(".").map { Base64.decode(it, Base64.URL_SAFE) }
    assertNull(JSONObject(String(header)).getJSONObject("jwk").opt("d"))
    val claims = JSONObject(String(payload))
    assertEquals("https://mac.tail1234.ts.net/ws", claims.getString("htu"))
    assertEquals(NOW / 1_000, claims.getLong("iat"))
    assertEquals("PEaenWxYddN6Q_NT1PiOYfz4EsZu7jRXRlpAsNpBU-A", claims.getString("ath"))
    assertEquals(64, signature.size)
  }
}
