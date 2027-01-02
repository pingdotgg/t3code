package com.margelo.nitro.app.t3uikit

import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.drawable.BitmapDrawable
import android.graphics.pdf.LoadParams
import android.graphics.pdf.PdfRenderer
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import kotlin.math.max
import kotlin.math.min

class HybridPdfView
private constructor(
  private val scrollView: ScrollView,
  private val container: LinearLayout,
  override val nativeState: ViewState,
) : HybridPdfViewSpec(), NativeView, ViewOperations by nativeState {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var loadedUrl = ""
  private var appliedPassword = ""
  @Volatile private var loadGeneration = 0L
  private var cachedFile: File? = null
  @Volatile private var tempFile: File? = null
  private var onLoadEndListener: Callback<(pageCount: Double) -> Unit>? = null
  private var onPasswordRequiredListener: Callback<(incorrect: Boolean) -> Unit>? = null
  private var onErrorListener: Callback<(message: String) -> Unit>? = null
  private var onLinkPressListener: Callback<(url: String) -> Unit>? = null

  override var url: String = ""
  override var password: String = ""
  override var initialPage: Double = 1.0

  override fun setOnLoadEnd(listener: Callback<(pageCount: Double) -> Unit>?) {
    onLoadEndListener = listener
    if (listener == null) releaseIfClosed()
  }

  override fun setOnPasswordRequired(listener: Callback<(incorrect: Boolean) -> Unit>?) {
    onPasswordRequiredListener = listener
  }

  override fun setOnError(listener: Callback<(message: String) -> Unit>?) {
    onErrorListener = listener
  }

  override fun setOnLinkPress(listener: Callback<(url: String) -> Unit>?) {
    onLinkPressListener = listener
  }

  override fun afterUpdate() {
    nativeState.afterUpdate()
    if (url != loadedUrl) {
      loadedUrl = url
      appliedPassword = password
      loadPdf(url, password, initialPage.toInt())
    } else if (password != appliedPassword) {
      appliedPassword = password
      val existing = cachedFile
      if (existing != null) {
        renderFile(existing, password, initialPage.toInt(), ++loadGeneration)
      }
    }
  }

  private fun loadPdf(urlString: String, pwd: String, startPage: Int) {
    val gen = ++loadGeneration
    mainHandler.post { container.removeAllViews() }
    tempFile?.delete()
    tempFile = null
    cachedFile = null
    if (urlString.isBlank()) return

    ioExecutor.execute {
      try {
        val file = if (urlString.startsWith("file://")) {
          File(Uri.parse(urlString).path ?: "")
        } else {
          val dest = File.createTempFile("t3pdf_", ".pdf", AndroidHost.context.cacheDir)
          val conn = URL(urlString).openConnection() as HttpURLConnection
          conn.connectTimeout = 15_000
          conn.readTimeout = 30_000
          val status = conn.responseCode
          if (status >= 400) {
            dest.delete()
            mainHandler.post {
              if (loadGeneration == gen) onErrorListener?.callAndForget("HTTP $status")
            }
            return@execute
          }
          conn.inputStream.use { input ->
            FileOutputStream(dest).use { output -> input.copyTo(output) }
          }
          tempFile = dest
          if (loadGeneration != gen) dest.delete()
          dest
        }
        if (loadGeneration != gen) return@execute
        cachedFile = file
        renderFile(file, pwd, startPage, gen)
      } catch (error: Throwable) {
        mainHandler.post {
          if (loadGeneration == gen) {
            onErrorListener?.callAndForget(error.message ?: "Could not load PDF.")
          }
        }
      }
    }
  }

  private fun renderFile(file: File, pwd: String, startPage: Int, gen: Long) {
    ioExecutor.execute {
      var fd: ParcelFileDescriptor? = null
      var renderer: PdfRenderer? = null
      try {
        fd = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
        renderer = if (Build.VERSION.SDK_INT >= 35 && pwd.isNotEmpty()) {
          val params = LoadParams.Builder().setPassword(pwd).build()
          PdfRenderer(fd, params)
        } else {
          PdfRenderer(fd)
        }
        val count = renderer.pageCount
        val targetWidth = max(AndroidHost.context.resources.displayMetrics.widthPixels, 720)
        val limit = min(count, 80)
        val firstPage = if (startPage in 1..limit) startPage else 1
        val gap = (8 * scrollView.resources.displayMetrics.density).toInt()
        var shown = false
        val show = {
          shown = true
          onLoadEndListener?.callAndForget(count.toDouble())
        }
        if (limit == 0) mainHandler.post { if (loadGeneration == gen) show() }
        for (i in 0 until limit) {
          if (loadGeneration != gen) return@execute
          val bitmap = renderer.openPage(i).use { page ->
            val scale = targetWidth.toFloat() / max(page.width, 1).toFloat()
            val height = max((page.height * scale).toInt(), 1)
            val bitmap = Bitmap.createBitmap(targetWidth, height, Bitmap.Config.ARGB_8888)
            bitmap.eraseColor(Color.WHITE)
            page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
            bitmap
          }
          mainHandler.post {
            if (loadGeneration != gen) {
              bitmap.recycle()
              return@post
            }
            if (i == 0) container.removeAllViews()
            val imageView = ImageView(scrollView.context).apply {
              setImageBitmap(bitmap)
              adjustViewBounds = true
              scaleType = ImageView.ScaleType.FIT_CENTER
              setBackgroundColor(Color.WHITE)
              layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
              ).apply {
                if (i > 0) topMargin = gap
              }
            }
            container.addView(imageView)
            if (shown || i + 1 < firstPage) return@post
            if (firstPage == 1) {
              show()
              return@post
            }
            scrollView.post {
              if (shown || loadGeneration != gen) return@post
              // The jump falls short until enough pages follow the target page.
              val top = container.getChildAt(firstPage - 1).top
              scrollView.scrollTo(0, top)
              if (scrollView.scrollY == top || i == limit - 1) show()
            }
          }
        }
      } catch (_: SecurityException) {
        mainHandler.post {
          if (loadGeneration == gen) {
            onPasswordRequiredListener?.callAndForget(pwd.isNotEmpty())
          }
        }
      } catch (error: Throwable) {
        mainHandler.post {
          if (loadGeneration == gen) {
            // Stops a queued jump: its page is gone and the load did not finish.
            loadGeneration++
            container.removeAllViews()
            onErrorListener?.callAndForget(error.message ?: "The PDF could not be rendered.")
          }
        }
      } finally {
        runCatching { renderer?.close() }
        runCatching { fd?.close() }
      }
    }
  }

  /**
   * Stops drawing and frees the pages once the PDF is closed. JS can keep a closed view alive for
   * long, and does not know how much memory the pages take.
   * PdfView.tsx clears the listener when React removes the view. Detaching alone is not a close: a
   * recreated Activity attaches the view again.
   */
  private fun releaseIfClosed() {
    mainHandler.post {
      if (onLoadEndListener != null || scrollView.isAttachedToWindow) return@post
      loadGeneration++
      // A view that is shown again loads its file again.
      loadedUrl = ""
      tempFile?.delete()
      for (i in 0 until container.childCount) {
        ((container.getChildAt(i) as ImageView).drawable as BitmapDrawable).bitmap.recycle()
      }
      container.removeAllViews()
    }
  }

  init {
    nativeState.bind(this)
    scrollView.addOnAttachStateChangeListener(
      object : View.OnAttachStateChangeListener {
        override fun onViewAttachedToWindow(view: View) = Unit

        override fun onViewDetachedFromWindow(view: View) = releaseIfClosed()
      },
    )
  }

  companion object : HybridPdfViewSpec.Companion {
    private val ioExecutor = Executors.newSingleThreadExecutor()

    override fun constructor(): HybridPdfView {
      val context = AndroidHost.context
      val container = LinearLayout(context).apply {
        orientation = LinearLayout.VERTICAL
        gravity = Gravity.CENTER_HORIZONTAL
      }
      val scrollView = ScrollView(context).apply {
        isFillViewport = true
        addView(
          container,
          ViewGroup.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
          ),
        )
      }
      return HybridPdfView(scrollView, container, ViewState(scrollView))
    }
  }
}
