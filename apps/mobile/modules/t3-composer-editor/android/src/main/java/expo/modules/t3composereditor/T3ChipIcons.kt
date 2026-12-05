package expo.modules.t3composereditor

import android.content.ComponentCallbacks2
import android.content.Context
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.LruCache
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.lang.ref.WeakReference
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executor
import java.util.concurrent.Executors

internal open class T3ChipIconCache(
  private val downloads: Executor = Executors.newSingleThreadExecutor { runnable ->
    Thread(runnable, "t3-chip-icons").apply { isDaemon = true }
  },
  private val postMain: (Runnable) -> Unit = Handler(Looper.getMainLooper())::post,
  private val openConnection: (String) -> HttpURLConnection? = { uri ->
    URL(uri).openConnection() as? HttpURLConnection
  }
) {
  private val images = object : LruCache<String, Bitmap>(MAX_CACHE_BYTES) {
    override fun sizeOf(key: String, value: Bitmap): Int =
      value.allocationByteCount.coerceAtLeast(1)
  }
  private val pending = HashMap<String, MutableSet<(String) -> Unit>>()
  private var registeredApplication: WeakReference<Context>? = null

  private val trimCallbacks = object : ComponentCallbacks2 {
    override fun onTrimMemory(level: Int) = trimMemory(level)
    override fun onConfigurationChanged(newConfig: Configuration) = Unit
    override fun onLowMemory() = images.evictAll()
  }

  fun cached(uri: String): Bitmap? = if (uri.isEmpty()) null else images.get(uri)

  fun load(context: Context, uri: String, onLoaded: (String) -> Unit): Bitmap? {
    ensureTrimCallback(context)
    return when {
      uri.isEmpty() -> null
      else -> images.get(uri) ?: when {
        uri.startsWith("http://") || uri.startsWith("https://") -> {
          download(uri, onLoaded)
          null
        }
        else -> decodeLocal(context, uri)?.also { images.put(uri, it) }
      }
    }
  }

  fun cancel(onLoaded: (String) -> Unit) {
    synchronized(pending) {
      pending.values.forEach { it.remove(onLoaded) }
    }
  }

  private fun trimMemory(level: Int) {
    @Suppress("DEPRECATION")
    when {
      level >= ComponentCallbacks2.TRIM_MEMORY_BACKGROUND ||
        level == ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL -> images.evictAll()
      level == ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN ||
        level == ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW ->
        images.trimToSize(images.maxSize() / 2)
    }
  }

  private fun ensureTrimCallback(context: Context) {
    val appContext = context.applicationContext ?: return
    synchronized(this) {
      if (registeredApplication?.get() === appContext) return
      appContext.registerComponentCallbacks(trimCallbacks)
      registeredApplication = WeakReference(appContext)
    }
  }

  private fun download(uri: String, onLoaded: (String) -> Unit) {
    val shouldStart: Boolean
    synchronized(pending) {
      val waiting = pending[uri]
      if (waiting != null) {
        waiting.add(onLoaded)
        shouldStart = false
      } else {
        pending[uri] = linkedSetOf(onLoaded)
        shouldStart = true
      }
    }
    if (!shouldStart) return
    downloads.execute {
      val bitmap = runCatching {
        fetchRemoteBytes(uri)?.let { bytes ->
          decodeSampled { opts -> BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts) }
        }
      }.getOrNull()
      postMain {
        val callbacks = synchronized(pending) {
          pending.remove(uri)?.toList().orEmpty()
        }
        if (bitmap != null) {
          images.put(uri, bitmap)
          callbacks.forEach { it(uri) }
        }
      }
    }
  }

  private fun fetchRemoteBytes(uri: String): ByteArray? {
    val connection = openConnection(uri) ?: return null
    return try {
      connection.connectTimeout = DOWNLOAD_TIMEOUT_MS
      connection.readTimeout = DOWNLOAD_TIMEOUT_MS
      val withinLimit = connection.responseCode in 200..299 &&
        connection.contentLengthLong <= MAX_DOWNLOAD_BYTES
      if (withinLimit) {
        connection.inputStream.use { readBoundedBytes(it, MAX_DOWNLOAD_BYTES) }
      } else {
        null
      }
    } finally {
      connection.disconnect()
    }
  }

  private fun readBoundedBytes(input: InputStream, maxBytes: Int): ByteArray? {
    val output = ByteArrayOutputStream()
    val buffer = ByteArray(8192)
    var total = 0
    while (true) {
      val read = input.read(buffer)
      if (read < 0) break
      total += read
      if (total > maxBytes) return null
      output.write(buffer, 0, read)
    }
    return output.toByteArray()
  }

  private fun decodeLocal(context: Context, uri: String): Bitmap? = runCatching {
    when {
      uri.startsWith("/") -> decodeSampled { opts -> BitmapFactory.decodeFile(uri, opts) }
      uri.startsWith("file:") -> Uri.parse(uri).path?.let { path ->
        decodeSampled { opts -> BitmapFactory.decodeFile(path, opts) }
      }
      else -> context.resources.getIdentifier(uri, "drawable", context.packageName)
        .takeIf { it != 0 }
        ?.let { resId ->
          // Chips scale to 1em when drawn, so skip density upscaling on bundled drawables.
          decodeSampled(scaled = false) { opts ->
            BitmapFactory.decodeResource(context.resources, resId, opts)
          }
        }
    }
  }.getOrNull()

  private inline fun decodeSampled(
    scaled: Boolean = true,
    decode: (BitmapFactory.Options) -> Bitmap?
  ): Bitmap? {
    val bounds = BitmapFactory.Options().apply {
      inJustDecodeBounds = true
      inScaled = scaled
    }
    decode(bounds)
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
    val sample = calculateInSampleSize(bounds.outWidth, bounds.outHeight, MAX_ICON_DIMENSION_PX)
    return decode(
      BitmapFactory.Options().apply {
        inSampleSize = sample
        inScaled = scaled
      }
    )
  }

  companion object {
    internal const val MAX_CACHE_BYTES = 4 * 1024 * 1024
    internal const val MAX_ICON_DIMENSION_PX = 256
    internal const val MAX_DOWNLOAD_BYTES = 4 * 1024 * 1024
    internal const val DOWNLOAD_TIMEOUT_MS = 10_000

    internal fun calculateInSampleSize(width: Int, height: Int, maxDimension: Int): Int {
      val target = maxDimension.coerceAtLeast(1).toLong()
      val maxSide = maxOf(width, height).toLong()
      var sample = 1L
      while (sample <= Int.MAX_VALUE / 2 && maxSide > target * sample) {
        sample *= 2
      }
      return sample.toInt()
    }
  }
}

internal object T3ChipIcons : T3ChipIconCache()
