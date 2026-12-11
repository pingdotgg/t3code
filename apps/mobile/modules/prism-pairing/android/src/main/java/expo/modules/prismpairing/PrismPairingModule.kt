package expo.modules.prismpairing

import android.content.Context
import android.content.RestrictionsManager
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.security.MessageDigest

// Fork-only: the Prism Android app reads pairing links from its managed configuration.
class PrismPairingModule : Module() {
  private fun pairingFingerprint(url: String): String = MessageDigest.getInstance("SHA-256")
    .digest(url.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }

  override fun definition() = ModuleDefinition {
    Name("PrismPairing")

    AsyncFunction("getPrismPairingUrls") {
      val context = appContext.reactContext ?: return@AsyncFunction emptyList<String>()
      if (context.packageName != "at.quickme.t3chat") return@AsyncFunction emptyList<String>()
      val restrictions =
        context.getSystemService(RestrictionsManager::class.java).applicationRestrictions
      val prefs = context.getSharedPreferences("prism-pairing", Context.MODE_PRIVATE)
      restrictions.getStringArray("prism_pairing_urls").orEmpty().distinct()
        .filterNot { prefs.getBoolean(pairingFingerprint(it), false) }
    }

    AsyncFunction("markPrismPairingComplete") { url: String ->
      val context = appContext.reactContext ?: return@AsyncFunction
      if (context.packageName != "at.quickme.t3chat") return@AsyncFunction
      context.getSharedPreferences("prism-pairing", Context.MODE_PRIVATE)
        .edit().putBoolean(pairingFingerprint(url), true).apply()
    }
  }
}
