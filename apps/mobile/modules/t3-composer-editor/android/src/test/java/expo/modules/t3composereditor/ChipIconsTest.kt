package expo.modules.t3composereditor

import android.content.ComponentCallbacks2
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Typeface
import android.text.SpannableStringBuilder
import android.text.Spanned
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.util.ArrayDeque
import java.util.concurrent.Executor

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], manifest = Config.NONE)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ChipIconsTest {
  @get:Rule
  val tempDir = TemporaryFolder()

  private val application = RuntimeEnvironment.getApplication()

  private class ManualExecutor : Executor {
    private val queue = ArrayDeque<Runnable>()

    override fun execute(command: Runnable) {
      queue.addLast(command)
    }

    fun runAll() {
      while (queue.isNotEmpty()) queue.removeFirst().run()
    }
  }

  private class FakeHttpConnection(
    uri: String,
    private val statusCode: Int = 200,
    private val declaredLength: Long = -1L,
    private val body: ByteArray = ByteArray(0),
    private val failure: Exception? = null
  ) : HttpURLConnection(URL(uri)) {
    var streamOpened = false

    override fun connect() = Unit
    override fun disconnect() = Unit
    override fun usingProxy(): Boolean = false

    override fun getResponseCode(): Int {
      failure?.let { throw it }
      return statusCode
    }

    override fun getContentLengthLong(): Long = declaredLength

    override fun getInputStream(): InputStream {
      streamOpened = true
      failure?.let { throw it }
      return ByteArrayInputStream(body)
    }
  }

  private fun pngBytes(width: Int, height: Int, color: Int = Color.RED): ByteArray {
    val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
    bitmap.eraseColor(color)
    val bytes = ByteArrayOutputStream().use { out ->
      bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
      out.toByteArray()
    }
    bitmap.recycle()
    return bytes
  }

  private fun writePng(name: String, width: Int, height: Int, color: Int = Color.RED): String {
    val file = File(tempDir.root, name)
    FileOutputStream(file).use { it.write(pngBytes(width, height, color)) }
    return file.absolutePath
  }

  private fun drawChipHasRedPixel(chip: T3ContextChip, loader: ChipIconLoader): Boolean {
    val surface = Bitmap.createBitmap(
      chip.width.toInt().coerceAtLeast(32),
      chip.height.toInt().coerceAtLeast(32),
      Bitmap.Config.ARGB_8888
    )
    val canvas = Canvas(surface)
    chip.draw(canvas, 0f, 0f, loader.resolve(chip.iconUri))
    val hasRed = (0 until (chip.width / 2).toInt().coerceAtLeast(1)).any { x ->
      (0 until surface.height).any { y ->
        val pixel = surface.getPixel(x, y)
        Color.alpha(pixel) > 0 && Color.red(pixel) > 200 && Color.green(pixel) < 50
      }
    }
    surface.recycle()
    return hasRed
  }

  @Test
  fun oversizedLocalAndRemoteImagesAreDownsampledWithinLimit() {
    val executor = ManualExecutor()
    val remotePng = pngBytes(1024, 512, Color.BLUE)
    val cache = T3ChipIconCache(
      downloads = executor,
      postMain = Runnable::run,
      openConnection = { uri ->
        FakeHttpConnection(uri, declaredLength = remotePng.size.toLong(), body = remotePng)
      }
    )

    val oddOversized = cache.load(application, writePng("odd513.png", 513, 513)) {}
    assertNotNull(oddOversized)
    assertTrue(oddOversized!!.width <= 256 && oddOversized.height <= 256)
    assertEquals(4, T3ChipIconCache.calculateInSampleSize(513, 513, 256))
    assertEquals(2, T3ChipIconCache.calculateInSampleSize(512, 512, 256))

    val remoteUri = "https://example.test/huge.png"
    assertNull(cache.load(application, remoteUri) {})
    executor.runAll()
    val remote = cache.cached(remoteUri)
    assertNotNull(remote)
    assertTrue(remote!!.width <= 256 && remote.height <= 256)
  }

  @Test
  fun byteBudgetAndMemoryTrimCallbacksEvictCachedBitmaps() {
    val cache = T3ChipIconCache(downloads = ManualExecutor(), postMain = Runnable::run)
    // 20 bitmaps at 256x256 ARGB_8888 = 5 MiB > 4 MiB cache ceiling.
    val paths = (0 until 20).map { index -> writePng("icon_$index.png", 256, 256) }
    paths.forEach { path -> cache.load(application, path) {} }
    assertNull(cache.cached(paths.first()))
    assertNotNull(cache.cached(paths.last()))

    application.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN)
    assertNull(cache.cached(paths[4]))
    assertNotNull(cache.cached(paths.last()))

    application.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_BACKGROUND)
    assertNull(cache.cached(paths.last()))

    assertNotNull(cache.load(application, paths.last()) {})
    application.onLowMemory()
    assertNull(cache.cached(paths.last()))
  }

  @Test
  fun remoteDownloadsRejectOversizedResponsesAndRecoverAfterTimeout() {
    val executor = ManualExecutor()
    val validPng = pngBytes(32, 32, Color.CYAN)
    // Valid PNG padded past the 4 MiB cap still decodes if the byte cap is removed.
    val paddedValidPng = validPng + ByteArray(T3ChipIconCache.MAX_DOWNLOAD_BYTES + 1)
    assertNotNull(BitmapFactory.decodeByteArray(paddedValidPng, 0, paddedValidPng.size))

    val connections = mutableMapOf<String, FakeHttpConnection>()
    val cache = T3ChipIconCache(
      downloads = executor,
      postMain = Runnable::run,
      openConnection = { uri ->
        val conn = when {
          uri.endsWith("/declared.png") -> FakeHttpConnection(
            uri,
            declaredLength = (T3ChipIconCache.MAX_DOWNLOAD_BYTES + 1).toLong(),
            body = validPng
          )
          uri.endsWith("/streamed.png") ->
            FakeHttpConnection(uri, declaredLength = -1L, body = paddedValidPng)
          uri.endsWith("/timeout.png") ->
            FakeHttpConnection(uri, failure = SocketTimeoutException("read timed out"))
          else -> FakeHttpConnection(uri, declaredLength = validPng.size.toLong(), body = validPng)
        }
        connections[uri] = conn
        conn
      }
    )

    val declaredUri = "https://example.test/declared.png"
    val streamedUri = "https://example.test/streamed.png"
    val timeoutUri = "https://example.test/timeout.png"
    val goodUri = "https://example.test/good.png"
    var goodLoaded = false

    cache.load(application, declaredUri) { error("Declared oversized response must not notify") }
    cache.load(application, streamedUri) { error("Streamed oversized response must not notify") }
    cache.load(application, timeoutUri) { error("Timed-out response must not notify") }
    cache.load(application, goodUri) { goodLoaded = true }
    executor.runAll()

    assertFalse(connections.getValue(declaredUri).streamOpened)
    assertNull(cache.cached(declaredUri))
    assertNull(cache.cached(streamedUri))
    assertNull(cache.cached(timeoutUri))
    assertTrue(goodLoaded)
    assertNotNull(cache.cached(goodUri))
  }

  @Test
  fun evictedChipIconsRecoverOnRedrawAndCoalesceAcrossViewsWithoutSpinning() {
    val executor = ManualExecutor()
    val remotePng = pngBytes(64, 64, Color.RED)
    var requests = 0
    val cache = T3ChipIconCache(
      downloads = executor,
      postMain = Runnable::run,
      openConnection = { uri ->
        requests += 1
        if (uri.endsWith("/missing.png")) {
          FakeHttpConnection(uri, statusCode = 404)
        } else {
          FakeHttpConnection(uri, declaredLength = remotePng.size.toLong(), body = remotePng)
        }
      }
    )

    val iconPath = writePng("local.png", 64, 64, Color.RED)
    val localLoader = ChipIconLoader(
      application,
      {},
      cache,
      loaded = cache.load(application, iconPath) {} != null
    )
    val chip = T3ContextChip(
      content = T3ContextChip.Content(label = "index.ts", iconUri = iconPath),
      fontSize = 16f,
      chipTypeface = Typeface.SANS_SERIF,
      color = Color.BLACK,
      maximumWidth = 300f,
      density = 2f,
    )
    application.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_BACKGROUND)
    assertNull(cache.cached(iconPath))
    assertTrue(drawChipHasRedPixel(chip, localLoader))

    // Two views share one evicted remote icon; both receive the redraw callback from one fetch.
    val remoteUri = "https://example.test/remote.png"
    var viewANotified = 0
    var viewBNotified = 0
    val ownerA = Any()
    val ownerB = Any()
    val listenerA = WeakChipIconListener(ownerA) { _, _ -> viewANotified += 1 }
    val listenerB = WeakChipIconListener(ownerB) { _, _ -> viewBNotified += 1 }
    val loaderA = ChipIconLoader(application, listenerA, cache, loaded = true)
    val loaderB = ChipIconLoader(application, listenerB, cache, loaded = true)

    assertNull(loaderA.resolve(remoteUri))
    assertNull(loaderB.resolve(remoteUri))
    cache.cancel(listenerA)
    executor.runAll()
    assertEquals(1, requests)
    assertEquals(0, viewANotified)
    assertEquals(1, viewBNotified)
    assertNotNull(ownerA)
    assertNotNull(ownerB)

    // Failed icon does not spin on repeated draws.
    val missingUri = "https://example.test/missing.png"
    val missingLoader = ChipIconLoader(application, {}, cache, loaded = false)
    val beforeMissing = requests
    cache.load(application, missingUri) {}
    executor.runAll()
    repeat(3) { assertNull(missingLoader.resolve(missingUri)) }
    executor.runAll()
    assertEquals(beforeMissing + 1, requests)
  }

  @Test
  fun evictionThrashStopsAfterOneRetryPerSpan() {
    val executor = ManualExecutor()
    val remotePng = pngBytes(256, 256, Color.GREEN)
    var requests = 0
    val cache = T3ChipIconCache(
      downloads = executor,
      postMain = Runnable::run,
      openConnection = { uri ->
        requests += 1
        FakeHttpConnection(uri, declaredLength = remotePng.size.toLong(), body = remotePng)
      }
    )

    // 17 bitmaps at 256x256 ARGB_8888 = 4.25 MiB > 4 MiB cache budget.
    var redrawRequested = false
    val editable = SpannableStringBuilder()
    val loaders = mutableMapOf<String, ChipIconLoader>()
    val onLoaded: (String) -> Unit = { uri ->
      redrawChipsWithIcon(editable, uri)
      redrawRequested = true
    }
    val uris = (0 until 17).map { index -> "https://example.test/thrash_$index.png" }
    uris.forEachIndexed { index, uri ->
      val loader = ChipIconLoader(application, onLoaded, cache, loaded = false)
      loaders[uri] = loader
      editable.append("x")
      val chip = T3ContextChip(
        content = T3ContextChip.Content(label = "chip_$index", iconUri = uri),
        fontSize = 16f,
        chipTypeface = Typeface.SANS_SERIF,
        color = Color.BLACK,
        maximumWidth = 300f,
        density = 2f,
      )
      editable.setSpan(
        ComposerChipSpan(chip, loader),
        index,
        index + 1,
        Spanned.SPAN_EXCLUSIVE_EXCLUSIVE
      )
      cache.load(application, uri, onLoaded)
    }
    executor.runAll()
    assertEquals(17, requests)

    var redraws = 0
    while (redrawRequested && redraws < 50) {
      redrawRequested = false
      redraws += 1
      uris.forEach { uri -> loaders.getValue(uri).resolve(uri) }
      executor.runAll()
    }
    assertFalse(redrawRequested)
    assertEquals(19, requests)

    // Subsequent draws trigger no further downloads once eviction recovery has run.
    uris.forEach { uri -> loaders.getValue(uri).resolve(uri) }
    executor.runAll()
    assertEquals(19, requests)

    // Foreground reload recovers the evicted span and resets retry budgets for cached spans too.
    reloadMissingChipIcons(editable, application, onLoaded, cache)
    executor.runAll()
    assertEquals(20, requests)
    assertNotNull(cache.cached(uris.first()))

    application.onTrimMemory(ComponentCallbacks2.TRIM_MEMORY_BACKGROUND)
    val secondUri = uris[1]
    assertNull(loaders.getValue(secondUri).resolve(secondUri))
    executor.runAll()
    assertEquals(21, requests)
    assertNotNull(cache.cached(secondUri))
  }
}
