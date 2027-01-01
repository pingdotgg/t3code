package expo.modules.t3websocket

import android.content.Context
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONObject

private const val KEYCHAIN_SERVICE = "key_v1"
private const val CIPHER = "AES/GCM/NoPadding"

/**
 * Reads what expo-secure-store saved with its default options, which needs JavaScript otherwise.
 * Null for anything in another format.
 */
internal fun readSecureStore(context: Context, key: String): String? =
  context.getSharedPreferences("SecureStore", Context.MODE_PRIVATE)
    .getString("$KEYCHAIN_SERVICE-$key", null)
    ?.let(::JSONObject)
    ?.takeIf { it.optString("scheme") == "aes" && !it.optBoolean("requireAuthentication") }
    ?.let(::decrypt)

private fun decrypt(item: JSONObject): String? {
  val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
  val secret = keyStore.getKey("$CIPHER:$KEYCHAIN_SERVICE:keystoreUnauthenticated", null)
    ?: return null
  val iv = Base64.decode(item.getString("iv"), Base64.DEFAULT)
  val text = Base64.decode(item.getString("ct"), Base64.DEFAULT)
  val cipher = Cipher.getInstance(CIPHER)
  cipher.init(Cipher.DECRYPT_MODE, secret, GCMParameterSpec(item.getInt("tlen"), iv))
  return cipher.doFinal(text).toString(Charsets.UTF_8)
}
