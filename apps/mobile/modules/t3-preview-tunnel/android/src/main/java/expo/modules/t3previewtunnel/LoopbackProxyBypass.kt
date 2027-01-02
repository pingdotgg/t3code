package expo.modules.t3previewtunnel

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.net.Uri
import java.io.IOException
import java.net.InetAddress
import java.net.Proxy
import java.net.ProxySelector
import java.net.SocketAddress
import java.net.URI

/**
 * Keeps requests to 127.0.0.1 off the system's HTTP proxy. The app sends plaintext to its own
 * [E2eeForwarder] there, and a Wi-Fi or device proxy without a loopback exclusion would get it.
 */
internal object LoopbackProxyBypass : ProxySelector() {
  @Volatile private var system: ProxySelector? = null

  /** Android swaps in its own selector when the proxy settings change, so callers repeat this. */
  @Synchronized
  fun install() {
    val current = ProxySelector.getDefault()
    if (current === this) return
    system = current
    ProxySelector.setDefault(this)
  }

  override fun select(uri: URI?): List<Proxy> =
    if (isLoopback(uri?.host)) {
      listOf(Proxy.NO_PROXY)
    } else {
      system?.select(uri) ?: listOf(Proxy.NO_PROXY)
    }

  override fun connectFailed(uri: URI?, address: SocketAddress?, error: IOException?) {
    system?.connectFailed(uri, address, error)
  }

  private fun isLoopback(host: String?): Boolean {
    val name = host?.removeSurrounding("[", "]") ?: return false
    // Only literals: looking a name up here would block, and could answer with anything.
    val literal = name.contains(':') || name.matches(Regex("[0-9.]+"))
    return name.equals("localhost", ignoreCase = true) ||
      (literal && runCatching { InetAddress.getByName(name).isLoopbackAddress }.getOrDefault(false))
  }
}

/** Installs [LoopbackProxyBypass] before the app creates any HTTP client. */
class LoopbackProxyProvider : ContentProvider() {
  override fun onCreate(): Boolean {
    LoopbackProxyBypass.install()
    return true
  }

  override fun query(
    uri: Uri,
    projection: Array<out String>?,
    selection: String?,
    selectionArgs: Array<out String>?,
    sortOrder: String?
  ): Cursor? = null

  override fun getType(uri: Uri): String? = null

  override fun insert(uri: Uri, values: ContentValues?): Uri? = null

  override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0

  override fun update(
    uri: Uri,
    values: ContentValues?,
    selection: String?,
    selectionArgs: Array<out String>?
  ): Int = 0
}
