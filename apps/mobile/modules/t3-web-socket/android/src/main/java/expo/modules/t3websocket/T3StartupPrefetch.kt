package expo.modules.t3websocket

import android.content.Context
import android.content.SharedPreferences
import android.os.SystemClock
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

internal class PrefetchedResponse(val status: Int, val body: String, val contentType: String) {
  fun toRecord(): Map<String, Any> = mapOf("status" to status, "body" to body, "contentType" to contentType)
}

/**
 * Fetches `/.well-known/t3/environment` while the app starts, for the descriptor URLs JS asked
 * for early in the last launch, so JS does not wait a round trip for them. The URLs hold no
 * secret, and an environment JS stops asking for drops out after one launch.
 */
internal object T3StartupPrefetch {
  private const val PREFERENCES = "t3.startupPrefetch"
  private const val URLS_KEY = "descriptorUrls"
  private const val MAX_URLS = 4
  private const val TIMEOUT_MS = 3_000
  private const val RESPONSE_TTL_MS = 5_000L
  private const val REMEMBER_WINDOW_MS = 10_000L

  private class Entry(val startedAtMs: Long, val response: CompletableFuture<PrefetchedResponse?>)

  private val entries = ConcurrentHashMap<String, Entry>()
  private val requested = LinkedHashSet<String>()
  @Volatile private var preferences: SharedPreferences? = null
  @Volatile private var startedAtMs = 0L
  private val executor = Executors.newCachedThreadPool { runnable ->
    Thread(runnable, "t3-startup-prefetch").apply { isDaemon = true }
  }

  @Synchronized
  fun start(context: Context) {
    if (preferences != null) return
    val prefs = context.getSharedPreferences(PREFERENCES, Context.MODE_PRIVATE)
    startedAtMs = SystemClock.elapsedRealtime()
    preferences = prefs
    executor.execute {
      val urls = prefs.getString(URLS_KEY, null)?.split('\n')?.filter { it.isNotEmpty() }.orEmpty()
      // This launch records its own list, unless JS already started it.
      synchronized(requested) { if (requested.isEmpty()) prefs.edit().remove(URLS_KEY).apply() }
      for (url in urls.take(MAX_URLS)) fetch(url)
    }
  }

  fun takeIfReady(url: String): PrefetchedResponse? {
    remember(url)
    val entry = entries[url] ?: return null
    if (isExpired(entry)) {
      entries.remove(url, entry)
      return null
    }
    if (!entry.response.isDone || !entries.remove(url, entry)) return null
    return entry.response.getNow(null)
  }

  fun take(url: String, callback: (PrefetchedResponse?) -> Unit) {
    val entry = entries.remove(url)
    if (entry == null || isExpired(entry)) {
      callback(null)
      return
    }
    // The request's own timeouts complete the future.
    entry.response.whenComplete { response, _ -> callback(response) }
  }

  private fun isExpired(entry: Entry) = SystemClock.elapsedRealtime() - entry.startedAtMs > RESPONSE_TTL_MS

  private fun remember(url: String) {
    val prefs = preferences ?: return
    if (SystemClock.elapsedRealtime() - startedAtMs > REMEMBER_WINDOW_MS) return
    if (!url.startsWith("http://") && !url.startsWith("https://")) return
    synchronized(requested) {
      if (requested.size >= MAX_URLS || !requested.add(url)) return
      prefs.edit().putString(URLS_KEY, requested.joinToString("\n")).apply()
    }
  }

  private fun fetch(url: String) {
    val response = CompletableFuture<PrefetchedResponse?>()
    entries[url] = Entry(SystemClock.elapsedRealtime(), response)
    executor.execute {
      val result = runCatching {
        val connection = URL(url).openConnection() as HttpURLConnection
        try {
          connection.connectTimeout = TIMEOUT_MS
          connection.readTimeout = TIMEOUT_MS
          connection.setRequestProperty("Cache-Control", "no-cache")
          val status = connection.responseCode
          val stream = if (status >= 400) connection.errorStream else connection.inputStream
          PrefetchedResponse(
            status = status,
            body = stream?.bufferedReader()?.use { it.readText() }.orEmpty(),
            contentType = connection.contentType ?: "application/json",
          )
        } finally {
          connection.disconnect()
        }
      }.getOrNull()
      response.complete(result)
    }
  }
}
