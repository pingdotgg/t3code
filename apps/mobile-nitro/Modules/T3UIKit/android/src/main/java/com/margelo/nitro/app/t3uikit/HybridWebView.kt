package com.margelo.nitro.app.t3uikit

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.MotionEvent
import android.view.ViewConfiguration
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import kotlin.math.abs

class HybridWebView
private constructor(
  private val webView: WebView,
  override val nativeState: ViewState,
) : HybridWebViewSpec(), NativeView, ViewOperations by nativeState {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var dirtySource = false
  private var onMessageListener: Callback<(data: String) -> Unit>? = null
  private var onLoadEndListener: Callback<(url: String) -> Unit>? = null
  private var onLoadErrorListener: Callback<(status: Double, description: String) -> Unit>? = null
  private var onTerminateListener: Callback<() -> Unit>? = null

  override var source: WebViewSource? = null
    set(value) {
      if (field == value) return
      field = value
      dirtySource = true
    }

  override var allowedURLs: Array<String> = emptyArray()
  override var opensLinksExternally: Boolean = false

  override var javaScriptEnabled: Boolean = true
    @SuppressLint("SetJavaScriptEnabled")
    set(value) {
      field = value
      webView.settings.javaScriptEnabled = value
    }

  override var ephemeral: Boolean = false
  override var nested: Boolean = false

  override var scrollEnabled: Boolean = true
    set(value) {
      field = value
      webView.isVerticalScrollBarEnabled = value && !nested
      webView.isHorizontalScrollBarEnabled = value && !nested
    }

  override var injectedScript: String = ""

  override var mediaPlaybackRequiresUserAction: Boolean = true
    set(value) {
      field = value
      webView.settings.mediaPlaybackRequiresUserGesture = value
    }

  private var fullscreenVideo: FullscreenVideoChromeClient? = null

  override var allowsFullscreenVideo: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      fullscreenVideo?.exit()
      fullscreenVideo = if (value) FullscreenVideoChromeClient(webView) else null
      webView.webChromeClient = fullscreenVideo
    }

  private val touchSlop = ViewConfiguration.get(webView.context).scaledTouchSlop
  private var downX = 0f
  private var downY = 0f
  private var lastY = 0f
  private var keepsGesture = false

  // apps/mobile's rule (patches/react-native-webview): the page keeps sideways drags and pinches until every
  // finger lifts. The chat gets a vertical drag once the page cannot scroll further that way.
  private fun yieldsToParent(event: MotionEvent): Boolean {
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        downX = event.x
        downY = event.y
        lastY = downY
        keepsGesture = false
      }
      MotionEvent.ACTION_POINTER_DOWN -> keepsGesture = true
      MotionEvent.ACTION_MOVE -> {
        val dy = event.y - lastY
        lastY = event.y
        val distanceX = abs(event.x - downX)
        val distanceY = abs(event.y - downY)
        if (keepsGesture || maxOf(distanceX, distanceY) <= touchSlop) return false
        if (distanceX > distanceY) keepsGesture = true
        else return !scrollEnabled || (dy != 0f && !webView.canScrollVertically(if (dy > 0) -1 else 1))
      }
    }
    return false
  }

  override fun afterUpdate() {
    nativeState.afterUpdate()
    if (!dirtySource) return
    dirtySource = false
    val src = source ?: return
    val html = src.html
    val url = src.url
    when {
      html != null -> webView.loadDataWithBaseURL(src.baseURL ?: "about:blank", html, "text/html", "UTF-8", null)
      url != null -> webView.loadUrl(url)
      else -> webView.loadUrl("about:blank")
    }
  }

  override fun postToPage(json: String) {
    mainHandler.post {
      val script = "window.dispatchEvent(new MessageEvent('message', { data: $json }));"
      webView.evaluateJavascript(script, null)
    }
  }

  override fun runScript(source: String) {
    mainHandler.post {
      webView.evaluateJavascript(source, null)
    }
  }

  override fun setOnMessage(listener: Callback<(data: String) -> Unit>?) {
    onMessageListener = listener
  }

  override fun setOnLoadEnd(listener: Callback<(url: String) -> Unit>?) {
    onLoadEndListener = listener
  }

  override fun setOnLoadError(listener: Callback<(status: Double, description: String) -> Unit>?) {
    onLoadErrorListener = listener
  }

  override fun setOnTerminate(listener: Callback<() -> Unit>?) {
    onTerminateListener = listener
  }

  private inner class Bridge {
    @JavascriptInterface
    fun postMessage(data: String) {
      mainHandler.post { onMessageListener?.callAndForget(data) }
    }
  }

  @SuppressLint("SetJavaScriptEnabled", "ClickableViewAccessibility")
  private fun configureWebView() {
    webView.setOnTouchListener { _, event ->
      if (nested) webView.requestDisallowInterceptTouchEvent(!yieldsToParent(event))
      false
    }
    webView.setBackgroundColor(Color.TRANSPARENT)
    webView.settings.apply {
      javaScriptEnabled = this@HybridWebView.javaScriptEnabled
      domStorageEnabled = true
      mediaPlaybackRequiresUserGesture = this@HybridWebView.mediaPlaybackRequiresUserAction
      mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
      setSupportMultipleWindows(false)
      allowFileAccess = false
      allowContentAccess = false
    }
    webView.addJavascriptInterface(Bridge(), "ReactNativeWebView")
    webView.webViewClient = object : WebViewClient() {
      override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
        val target = request.url?.toString() ?: return false
        if (target == "about:blank") return false
        val normalized = target.substringBefore('#').trimEnd('/')
        if (allowedURLs.isNotEmpty() && allowedURLs.none { it.substringBefore('#').trimEnd('/') == normalized }) {
          if (opensLinksExternally) {
            runCatching {
              val intent = Intent(Intent.ACTION_VIEW, Uri.parse(target)).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
              }
              webView.context.startActivity(intent)
            }
          }
          return true
        }
        return false
      }

      override fun onPageFinished(view: WebView, url: String?) {
        if (injectedScript.isNotEmpty()) {
          view.evaluateJavascript(injectedScript, null)
        }
        onLoadEndListener?.callAndForget(url ?: "")
      }

      override fun onReceivedError(
        view: WebView,
        request: WebResourceRequest,
        error: WebResourceError,
      ) {
        if (request.isForMainFrame) {
          onLoadErrorListener?.callAndForget(0.0, error.description?.toString() ?: "Load failed")
        }
      }

      override fun onReceivedHttpError(
        view: WebView,
        request: WebResourceRequest,
        errorResponse: WebResourceResponse,
      ) {
        if (request.isForMainFrame) {
          onLoadErrorListener?.callAndForget(
            errorResponse.statusCode.toDouble(),
            errorResponse.reasonPhrase ?: "HTTP ${errorResponse.statusCode}",
          )
        }
      }

      override fun onRenderProcessGone(
        view: WebView,
        detail: RenderProcessGoneDetail,
      ): Boolean {
        mainHandler.post { onTerminateListener?.callAndForget() }
        return true
      }
    }
  }

  init {
    nativeState.bind(this)
    configureWebView()
  }

  companion object : HybridWebViewSpec.Companion {
    override fun constructor(): HybridWebView {
      val webView = WebView(AndroidHost.context)
      return HybridWebView(webView, ViewState(webView))
    }
  }
}
