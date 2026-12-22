package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.RectF
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.LruCache
import android.view.GestureDetector
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.widget.HorizontalScrollView
import android.widget.ImageView
import android.widget.LinearLayout
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import java.io.File
import java.net.URL
import java.util.concurrent.Executors
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt

class HybridImageGalleryView
private constructor(
  private val pager: PagingGalleryScrollView,
  override val nativeState: ViewState,
) : HybridImageGalleryViewSpec(), NativeView, ViewOperations by nativeState {
  private var appliedUrls: List<String> = emptyList()
  private var appliedInitialIndex = -1

  override var urls: Array<String> = emptyArray()
  override var initialIndex: Double = 0.0

  override fun afterUpdate() {
    nativeState.afterUpdate()
    val nextUrls = urls.toList()
    val targetIndex = max(0, initialIndex.toInt())
    if (nextUrls != appliedUrls || targetIndex != appliedInitialIndex) {
      appliedUrls = nextUrls
      appliedInitialIndex = targetIndex
      pager.configure(nextUrls, targetIndex)
    }
  }

  override fun setOnPageChange(listener: Callback<(index: Double) -> Unit>?) {
    pager.onPageChange = listener
  }

  init {
    nativeState.bind(this)
  }

  companion object : HybridImageGalleryViewSpec.Companion {
    override fun constructor(): HybridImageGalleryView {
      val pager = PagingGalleryScrollView(AndroidHost.context)
      return HybridImageGalleryView(pager, ViewState(pager))
    }
  }
}

private class PagingGalleryScrollView(context: Context) : HorizontalScrollView(context) {
  private val row = LinearLayout(context).apply { orientation = LinearLayout.HORIZONTAL }
  private val pages = ArrayList<ZoomableImageView>()
  private var currentPage = 0
  private var pendingPage: Int? = null
  var onPageChange: Callback<(index: Double) -> Unit>? = null

  init {
    isHorizontalScrollBarEnabled = false
    isFillViewport = true
    addView(
      row,
      ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.WRAP_CONTENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
      ),
    )
  }

  fun configure(urls: List<String>, initialIndex: Int) {
    if (urls.size == pages.size && pages.isNotEmpty()) {
      for (index in urls.indices) {
        pages[index].loadIfChanged(urls[index])
      }
      return
    }
    row.removeAllViews()
    pages.clear()
    val pageWidth = max(width, resources.displayMetrics.widthPixels)
    for (url in urls) {
      val page = ZoomableImageView(context)
      page.loadIfChanged(url)
      row.addView(page, LinearLayout.LayoutParams(pageWidth, ViewGroup.LayoutParams.MATCH_PARENT))
      pages.add(page)
    }
    val clamped = if (urls.isEmpty()) 0 else max(0, min(urls.size - 1, initialIndex))
    currentPage = clamped
    pendingPage = clamped
    requestLayout()
  }

  override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
    super.onSizeChanged(w, h, oldw, oldh)
    if (w <= 0) return
    for (page in pages) {
      val lp = page.layoutParams
      if (lp.width != w) {
        lp.width = w
        page.layoutParams = lp
      }
    }
    val target = pendingPage ?: currentPage
    pendingPage = null
    post { scrollTo(target * w, 0) }
  }

  override fun onTouchEvent(ev: MotionEvent): Boolean {
    val active = pages.getOrNull(currentPage)
    if (active != null && active.isZoomed) return false
    val handled = super.onTouchEvent(ev)
    if (ev.action == MotionEvent.ACTION_UP || ev.action == MotionEvent.ACTION_CANCEL) {
      snapToNearestPage()
    }
    return handled
  }

  private fun snapToNearestPage() {
    val w = width
    if (w <= 0 || pages.isEmpty()) return
    val next = max(0, min(pages.size - 1, (scrollX.toFloat() / w).roundToInt()))
    smoothScrollTo(next * w, 0)
    if (next != currentPage) {
      pages.getOrNull(currentPage)?.resetZoom()
      currentPage = next
      onPageChange?.callAndForget(next.toDouble())
    }
  }
}

private class ZoomableImageView(context: Context) : ImageView(context) {
  private val fittedBounds = RectF()
  private var zoomScale = 1f
  private var panX = 0f
  private var panY = 0f
  private var lastX = 0f
  private var lastY = 0f
  private var doubleTapX = 0f
  private var doubleTapY = 0f
  private var doubleTapHeld = false
  private val doubleTapSlop = ViewConfiguration.get(context).scaledTouchSlop * 2f
  private var loadGeneration = 0L
  private var currentUrl: String? = null

  val isZoomed: Boolean get() = zoomScale > 1.02f

  private val scaleDetector = ScaleGestureDetector(
    context,
    object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
      override fun onScale(detector: ScaleGestureDetector): Boolean {
        zoomScale = (zoomScale * detector.scaleFactor).coerceIn(1f, 5f)
        if (zoomScale <= 1.02f) {
          zoomScale = 1f
          panX = 0f
          panY = 0f
        }
        applyTransform()
        return true
      }
    },
  )

  private val gestureDetector = GestureDetector(
    context,
    object : GestureDetector.SimpleOnGestureListener() {
      override fun onDoubleTap(e: MotionEvent): Boolean {
        if (isZoomed) {
          resetZoom()
        } else {
          doubleTapX = e.x
          doubleTapY = e.y
          doubleTapHeld = true
          zoomToDoubleTap(2.5f)
        }
        return true
      }
    },
  )

  init {
    scaleType = ScaleType.FIT_CENTER
    // Quick scale measures in this view's coordinates, which the double-tap zoom moves under the
    // finger. dragDoubleTapZoom replaces it.
    scaleDetector.isQuickScaleEnabled = false
  }

  fun resetZoom() {
    zoomScale = 1f
    panX = 0f
    panY = 0f
    applyTransform()
  }

  private fun zoomToDoubleTap(scale: Float) {
    zoomScale = scale
    panX = (width / 2f - doubleTapX) * scale
    panY = (height / 2f - doubleTapY) * scale
    applyTransform()
  }

  /** Dragging the held second tap down zooms in and up zooms out; a small slide keeps the zoom. */
  private fun dragDoubleTapZoom(event: MotionEvent) {
    val point = floatArrayOf(event.x, event.y)
    matrix.mapPoints(point)
    val dragged = point[1] - lastY
    val distance = dragged - dragged.coerceIn(-doubleTapSlop, doubleTapSlop)
    zoomToDoubleTap((2.5f * 2f.pow(4f * distance / height)).coerceIn(1f, 5f))
  }

  private fun applyTransform() {
    scaleX = zoomScale
    scaleY = zoomScale
    fittedBounds.setEmpty()
    drawable?.let {
      fittedBounds.set(it.bounds)
      imageMatrix.mapRect(fittedBounds)
    }
    val maxX = max(0f, (fittedBounds.width() * zoomScale - width) / 2f)
    val maxY = max(0f, (fittedBounds.height() * zoomScale - height) / 2f)
    panX = panX.coerceIn(-maxX, maxX)
    panY = panY.coerceIn(-maxY, maxY)
    translationX = panX
    translationY = panY
  }

  override fun onTouchEvent(event: MotionEvent): Boolean {
    scaleDetector.onTouchEvent(event)
    gestureDetector.onTouchEvent(event)
    if (isZoomed || event.pointerCount > 1) {
      parent?.requestDisallowInterceptTouchEvent(true)
    }
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        lastX = event.x
        lastY = event.y
      }
      MotionEvent.ACTION_POINTER_DOWN -> {
        if (doubleTapHeld) {
          doubleTapHeld = false
          lastX = event.x
          lastY = event.y
        }
      }
      MotionEvent.ACTION_MOVE -> {
        if (doubleTapHeld) {
          dragDoubleTapZoom(event)
          return true
        }
        if (isZoomed && !scaleDetector.isInProgress) {
          panX += event.x - lastX
          panY += event.y - lastY
          applyTransform()
        }
        lastX = event.x
        lastY = event.y
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
        if (doubleTapHeld && !isZoomed) resetZoom()
        doubleTapHeld = false
      }
    }
    return true
  }

  fun loadIfChanged(urlString: String) {
    if (currentUrl == urlString && (drawable != null || urlString.isBlank())) return
    load(urlString)
  }

  private fun decodeBytes(bytes: ByteArray, urlString: String): Bitmap? {
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.let { return it }
    val isSvg =
      urlString.startsWith("data:image/svg+xml", ignoreCase = true) ||
        urlString.contains(".svg", ignoreCase = true) ||
        String(bytes, 0, min(bytes.size, 256), Charsets.UTF_8).contains("<svg")
    if (isSvg) {
      val png = runCatching { SvgRasterizer.rasterizeToPng(String(bytes, Charsets.UTF_8), 1600) }.getOrNull()
      if (png != null) return BitmapFactory.decodeByteArray(png, 0, png.size)
    }
    return null
  }

  fun load(urlString: String) {
    val gen = ++loadGeneration
    currentUrl = urlString
    setImageBitmap(null)
    resetZoom()
    if (urlString.isBlank()) return
    bitmapCache.get(urlString)?.let {
      setImageBitmap(it)
      return
    }
    ioExecutor.execute {
      val bitmap = runCatching {
        val bytes = when {
          urlString.startsWith("data:", ignoreCase = true) -> {
            val comma = urlString.indexOf(',')
            if (comma > 0) {
              val meta = urlString.substring(5, comma)
              val payload = urlString.substring(comma + 1).substringBefore('#')
              if (meta.contains(";base64", ignoreCase = true)) {
                Base64.decode(Uri.decode(payload), Base64.DEFAULT)
              } else {
                Uri.decode(payload).toByteArray(Charsets.UTF_8)
              }
            } else {
              null
            }
          }
          urlString.startsWith("file://") -> {
            File(Uri.parse(urlString).path ?: "").takeIf { it.isFile }?.readBytes()
          }
          else -> {
            URL(urlString).openStream().use { it.readBytes() }
          }
        }
        bytes?.let { decodeBytes(it, urlString) }
      }.getOrNull()
      if (bitmap != null) {
        bitmapCache.put(urlString, bitmap)
        mainHandler.post {
          if (loadGeneration == gen) {
            setImageBitmap(bitmap)
            if (isZoomed) applyTransform()
          }
        }
      }
    }
  }

  companion object {
    private val mainHandler = Handler(Looper.getMainLooper())
    private val ioExecutor = Executors.newFixedThreadPool(2)
    private val bitmapCache = LruCache<String, Bitmap>(16)
  }
}
