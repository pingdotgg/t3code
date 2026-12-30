package com.margelo.nitro.app.t3uikit

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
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

class HybridWebView
private constructor(
  private val webView: WebView,
  override val nativeState: ViewState,
) : HybridWebViewSpec(), NativeView, ViewOperations by nativeState {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var dirtySource = false
  private var failedUrl: String? = null
  private var onMessageListener: Callback<(data: String) -> Unit>? = null
  private var onLoadCommitListener: Callback<(url: String) -> Unit>? = null
  private var onLoadProgressListener: Callback<(progress: Double) -> Unit>? = null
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

  override fun afterUpdate() {
    nativeState.afterUpdate()
    if (!dirtySource) return
    dirtySource = false
    val src = source ?: return
    failedUrl = null
    val html = src.html
    val url = src.url
    when {
      html != null -> webView.loadDataWithBaseURL(src.baseURL ?: "about:blank", html, "text/html", "UTF-8", null)
      url != null -> webView.loadUrl(url)
      else -> webView.loadUrl("about:blank")
    }
  }

  private fun normalizeUrl(url: String): String = url.substringBefore('#').trimEnd('/')

  private fun isFailedUrl(url: String?): Boolean {
    val failed = failedUrl ?: return false
    if (failed.isEmpty() || url.isNullOrEmpty()) return true
    return normalizeUrl(url) == failed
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

  override fun setOnLoadCommit(listener: Callback<(url: String) -> Unit>?) {
    onLoadCommitListener = listener
  }

  override fun setOnLoadProgress(listener: Callback<(progress: Double) -> Unit>?) {
    onLoadProgressListener = listener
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

  @SuppressLint("SetJavaScriptEnabled")
  private fun configureWebView() {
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
    webView.webChromeClient = object : WebChromeClient() {
      override fun onProgressChanged(view: WebView, newProgress: Int) {
        onLoadProgressListener?.callAndForget(newProgress.toDouble() / 100.0)
      }
    }
    webView.webViewClient = object : WebViewClient() {
      override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
        // Chromium invokes onReceivedHttpError before onPageStarted for main-frame HTTP errors;
        // keep failedUrl intact until a different navigation starts.
        if (
          url != null &&
          url != "about:blank" &&
          !url.startsWith("chrome-error://") &&
          !isFailedUrl(url)
        ) {
          failedUrl = null
        }
      }

      override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
        val target = request.url?.toString() ?: return false
        if (target == "about:blank") return false
        val normalized = normalizeUrl(target)
        if (allowedURLs.isNotEmpty() && allowedURLs.none { normalizeUrl(it) == normalized }) {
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
        if (request.isForMainFrame) {
          failedUrl = null
        }
        return false
      }

      override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
        // Posted at navigation commit, unlike onPageCommitVisible which waits on render-blocking
        // subresources.
        if (isFailedUrl(url) || url?.startsWith("chrome-error://") == true) return
        onLoadCommitListener?.callAndForget(url ?: "")
      }

      override fun onPageFinished(view: WebView, url: String?) {
        if (isFailedUrl(url) || url?.startsWith("chrome-error://") == true) return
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
          failedUrl = request.url?.toString()?.let(::normalizeUrl) ?: ""
          onLoadErrorListener?.callAndForget(0.0, error.description?.toString() ?: "Load failed")
        }
      }

      override fun onReceivedHttpError(
        view: WebView,
        request: WebResourceRequest,
        errorResponse: WebResourceResponse,
      ) {
        if (request.isForMainFrame) {
          failedUrl = request.url?.toString()?.let(::normalizeUrl) ?: ""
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
