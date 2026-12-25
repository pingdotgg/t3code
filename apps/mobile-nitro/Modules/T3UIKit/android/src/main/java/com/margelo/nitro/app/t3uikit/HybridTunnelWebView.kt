package com.margelo.nitro.app.t3uikit

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.os.Handler
import android.os.Looper
import android.view.ViewGroup
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.webkit.Profile
import androidx.webkit.ProfileStore
import androidx.webkit.ProxyConfig
import androidx.webkit.ProxyController
import androidx.webkit.WebStorageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import kotlin.math.abs

class HybridTunnelWebView
private constructor(
  private val hostView: TunnelWebViewHost,
  override val nativeState: ViewState,
) : HybridTunnelWebViewSpec(), NativeView, ViewOperations by nativeState {
  override var environmentId: String = ""
    set(value) {
      if (field == value) return
      field = value
      if (value.isNotEmpty()) hostView.setEnvironment(value)
    }

  override var url: String = ""
    set(value) {
      if (field == value) return
      field = value
      if (value.isNotEmpty()) hostView.setUrlProp(value)
    }

  override var topInset: Double = 0.0
    set(value) {
      if (field == value) return
      field = value
      hostView.setTopInsetDp(value.toFloat())
    }

  override fun loadUrl(url: String) {
    hostView.loadUrl(url)
  }

  override fun goBack() {
    hostView.goBack()
  }

  override fun goForward() {
    hostView.goForward()
  }

  override fun reload() {
    hostView.reload()
  }

  override fun resolveAccess(requestId: String, url: String?) {
    hostView.resolveAccess(requestId, url)
  }

  override fun setOnAccessRequest(listener: Callback<(requestId: String) -> Unit>?) {
    hostView.onAccessRequest = listener?.let { cb -> { id -> cb.callAndForget(id) } }
  }

  override fun setOnNavigationChange(listener: Callback<(navigation: TunnelNavigation) -> Unit>?) {
    hostView.onNavigationChange = listener?.let { cb -> { nav -> cb.callAndForget(nav) } }
  }

  override fun setOnLoadError(listener: Callback<(error: TunnelLoadError) -> Unit>?) {
    hostView.onLoadError = listener?.let { cb -> { err -> cb.callAndForget(err) } }
  }

  override fun setOnPageScroll(listener: Callback<(y: Double) -> Unit>?) {
    hostView.onPageScroll = listener?.let { cb -> { y -> cb.callAndForget(y) } }
  }

  init {
    nativeState.bind(this)
  }

  companion object : HybridTunnelWebViewSpec.Companion {
    override fun constructor(): HybridTunnelWebView {
      val host = TunnelWebViewHost(AndroidHost.context)
      return HybridTunnelWebView(host, ViewState(host))
    }
  }
}

private fun tunnelProfileName(environmentId: String) = "t3-preview-tunnel-$environmentId"

/** Forgets a removed environment's sign-ins, which its profile keeps on disk. Main thread only. */
internal fun clearTunnelProfile(environmentId: String) {
  if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) return
  val store = ProfileStore.getInstance()
  val name = tunnelProfileName(environmentId)
  // Deletes everything, but throws once this launch has opened the profile.
  if (runCatching { store.deleteProfile(name) }.isSuccess) return
  store.getProfile(name)?.let { emptyProfile(it) }
}

private fun emptyProfile(profile: Profile) {
  if (WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA)) {
    WebStorageCompat.deleteBrowsingData(profile.webStorage) {}
  } else {
    // Older WebViews: this leaves service workers and Cache Storage behind.
    profile.webStorage.deleteAllData()
    profile.cookieManager.removeAllCookies(null)
    profile.cookieManager.flush()
  }
}

@SuppressLint("SetJavaScriptEnabled")
private class TunnelWebViewHost(context: Context) : FrameLayout(context) {
  var onAccessRequest: ((String) -> Unit)? = null
  var onNavigationChange: ((TunnelNavigation) -> Unit)? = null
  var onLoadError: ((TunnelLoadError) -> Unit)? = null
  var onPageScroll: ((Double) -> Unit)? = null

  private val main = Handler(Looper.getMainLooper())
  private val broker = TunnelAccessBroker()
  private var webView: WebView? = null
  private var listener: TunnelSocksListener? = null
  private var proxied = false
  private var pendingUrl: String? = null
  private var lastFailedUrl: String? = null
  private var loading = false
  private var environmentId: String? = null
  private var reportedScrollY = 0f
  private var lastPageColor = ""

  fun setTopInsetDp(insetDp: Float) {
    val px = (insetDp.coerceAtLeast(0f) * resources.displayMetrics.density).toInt()
    if (paddingTop != px) {
      setPadding(0, px, 0, 0)
    }
  }

  fun setEnvironment(envId: String) {
    if (envId == this.environmentId) return
    destroyWebView()
    this.environmentId = envId
    // Without profiles, environments would share one store; onAttachedToWindow reports it.
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) return
    val profile = tunnelProfileName(envId)
    ProfileStore.getInstance().getOrCreateProfile(profile)
    val wv = WebView(context)
    WebViewCompat.setProfile(wv, profile)
    wv.settings.javaScriptEnabled = true
    wv.settings.domStorageEnabled = true
    wv.webViewClient = object : WebViewClient() {
      override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
        lastFailedUrl = null
        report(true)
      }

      override fun onPageFinished(view: WebView, url: String?) {
        report(false)
        samplePageColor(view)
      }

      override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) =
        report(null)

      override fun onReceivedError(
        view: WebView,
        request: WebResourceRequest,
        error: WebResourceError,
      ) {
        if (request.isForMainFrame) {
          val failedUrl = request.url.toString()
          lastFailedUrl = failedUrl
          fail(
            code = error.errorCode,
            description = error.description.toString(),
            url = failedUrl,
            failure = listener?.lastFailure,
            debug = listener?.lastDebug.orEmpty(),
          )
        }
      }
    }
    wv.webChromeClient = object : WebChromeClient() {
      override fun onReceivedTitle(view: WebView, title: String?) = report(null)
    }
    wv.setOnScrollChangeListener { _, _, scrollY, _, _ -> reportScroll(scrollY) }
    addView(wv, LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
    this.webView = wv
    pendingUrl?.let { loadUrl(it) }
  }

  fun setUrlProp(nextUrl: String) {
    val current = webView?.url
    if (current == nextUrl && lastFailedUrl == null) return
    loadUrl(nextUrl)
  }

  fun loadUrl(url: String) {
    val wv = webView
    if (!proxied || wv == null) {
      pendingUrl = url
      return
    }
    pendingUrl = null
    lastFailedUrl = null
    main.post { wv.loadUrl(url) }
  }

  fun goBack() = main.post { webView?.goBack() }

  fun goForward() = main.post { webView?.goForward() }

  fun reload() = main.post {
    val failed = lastFailedUrl
    if (failed != null) {
      lastFailedUrl = null
      webView?.loadUrl(failed)
    } else {
      webView?.reload()
    }
  }

  fun resolveAccess(requestId: String, url: String?) {
    broker.resolve(requestId, url)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
      fail(
        -1,
        "This WebView cannot keep environments apart. Update Android System WebView.",
        "",
        null,
        "MULTI_PROFILE unsupported",
      )
      return
    }
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) {
      fail(-1, "This WebView cannot route localhost.", "", null, "PROXY_OVERRIDE unsupported")
      return
    }
    val socks = TunnelSocksListener {
      broker.request { requestId ->
        main.post { onAccessRequest?.invoke(requestId) }
      }
    }
    this.listener = socks
    val onSet = Runnable {
      main.post {
        if (this.listener !== socks) return@post
        proxied = true
        pendingUrl?.let { loadUrl(it) }
      }
    }
    for (scheme in listOf("socks5", "socks")) {
      val config = ProxyConfig.Builder()
        .addProxyRule("$scheme://127.0.0.1:${socks.port}")
        .addBypassRule("*")
        .removeImplicitRules()
        .build()
      val set = runCatching {
        ProxyController.getInstance().setProxyOverride(config, { it.run() }, onSet)
      }
      if (set.isSuccess) return
    }
    fail(-1, "This WebView cannot route localhost.", "", null, "setProxyOverride failed")
  }

  override fun onDetachedFromWindow() {
    super.onDetachedFromWindow()
    broker.cancelAll()
    if (listener != null) {
      runCatching { ProxyController.getInstance().clearProxyOverride({ it.run() }) {} }
    }
    listener?.close()
    listener = null
    proxied = false
  }

  private fun destroyWebView() {
    webView?.let {
      removeView(it)
      it.destroy()
    }
    webView = null
  }

  private fun fail(
    code: Int,
    description: String,
    url: String,
    failure: TunnelFailure?,
    debug: String,
  ) {
    onLoadError?.invoke(
      TunnelLoadError(
        code = code.toDouble(),
        description = description,
        url = url,
        debug = debug,
        cause = failure?.cause ?: "",
      ),
    )
  }

  private fun reportScroll(scrollY: Int) {
    val y = scrollY / resources.displayMetrics.density
    val moved = abs(y - reportedScrollY) >= SCROLL_STEP_DP
    if (!moved && !(y == 0f && reportedScrollY != 0f)) return
    reportedScrollY = y
    onPageScroll?.invoke(y.toDouble())
  }

  private fun report(nowLoading: Boolean?) {
    val wv = webView ?: return
    if (nowLoading != null) loading = nowLoading
    onNavigationChange?.invoke(
      TunnelNavigation(
        url = wv.url ?: "",
        title = wv.title ?: "",
        loading = loading,
        canGoBack = wv.canGoBack(),
        canGoForward = wv.canGoForward(),
        pageColor = lastPageColor,
      ),
    )
  }

  private fun samplePageColor(view: WebView) {
    val script = """
      (function(){
        var m = document.querySelector('meta[name="theme-color"]');
        var c = m && m.getAttribute('content');
        if (!c) {
          c = getComputedStyle(document.body || document.documentElement).backgroundColor;
        }
        return c || '';
      })();
    """.trimIndent()
    view.evaluateJavascript(script) { raw ->
      val hex = parseJsColorToHex(raw)
      if (hex != lastPageColor) {
        lastPageColor = hex
        report(null)
      }
    }
  }

  private fun parseJsColorToHex(raw: String?): String {
    val cleaned = raw?.trim()?.removeSurrounding("\"")?.trim() ?: return ""
    if (cleaned.startsWith("#") && (cleaned.length == 7 || cleaned.length == 4)) {
      return if (cleaned.length == 4) {
        "#${cleaned[1]}${cleaned[1]}${cleaned[2]}${cleaned[2]}${cleaned[3]}${cleaned[3]}"
      } else {
        cleaned.lowercase()
      }
    }
    val match = RGB_RE.matchEntire(cleaned) ?: return ""
    val r = match.groupValues[1].toIntOrNull()?.coerceIn(0, 255) ?: return ""
    val g = match.groupValues[2].toIntOrNull()?.coerceIn(0, 255) ?: return ""
    val b = match.groupValues[3].toIntOrNull()?.coerceIn(0, 255) ?: return ""
    val a = match.groupValues.getOrNull(4)?.toDoubleOrNull()
    if (a != null && a <= 0.01) return ""
    return String.format("#%02x%02x%02x", r, g, b)
  }

  companion object {
    private const val SCROLL_STEP_DP = 24f
    private val RGB_RE = Regex("^rgba?\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)(?:\\s*,\\s*([\\d.]+))?\\s*\\)$")
  }
}
