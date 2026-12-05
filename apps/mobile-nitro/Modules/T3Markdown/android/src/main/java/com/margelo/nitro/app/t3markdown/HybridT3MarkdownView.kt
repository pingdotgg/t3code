package com.margelo.nitro.app.t3markdown

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.text.Layout
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.TextPaint
import android.text.style.AbsoluteSizeSpan
import android.text.style.BackgroundColorSpan
import android.text.style.ClickableSpan
import android.text.style.ForegroundColorSpan
import android.text.style.LeadingMarginSpan
import android.text.style.LineBackgroundSpan
import android.text.style.LineHeightSpan
import android.text.style.ReplacementSpan
import android.text.style.StrikethroughSpan
import android.text.style.StyleSpan
import android.text.style.TypefaceSpan
import android.util.Base64
import android.util.LruCache
import android.util.TypedValue
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.widget.TextView
import com.margelo.nitro.app.t3highlights.T3HighlightsNative
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.LayoutNode
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import java.io.File
import java.lang.ref.WeakReference
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.min
import kotlin.math.roundToInt
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject

class HybridT3MarkdownView
private constructor(
  private val textView: MarkdownTextView,
  override val nativeState: ViewState,
) : HybridT3MarkdownViewSpec(), NativeView, ViewOperations by nativeState {
  private var dirty = false
  private var onLinkPressListener: Callback<(url: String) -> Unit>? = null
  private var onLinkMenuActionListener: Callback<(url: String, id: String) -> Unit>? = null
  private var onImagePressListener: Callback<(url: String) -> Unit>? = null
  private var onLayoutInvalidatedListener: Callback<() -> Unit>? = null
  private var onTaskListItemPressListener: Callback<(index: Double, checked: Boolean, text: String) -> Unit>? = null

  override var markdown: String = ""
    set(value) {
      if (field == value) return
      field = value
      dirty = true
    }

  override var styleJson: String = ""
    set(value) {
      if (field == value) return
      field = value
      dirty = true
    }

  override var streaming: Boolean = false

  override var linksJson: String = ""
    set(value) {
      if (field == value) return
      field = value
      dirty = true
    }

  override var linkMenusJson: String = ""

  // The text view already measures to its content when offered more width than it needs.
  override var hugsContent: Boolean = false

  override var blockSlotsJson: String = ""

  override fun setOnLayoutInvalidated(listener: Callback<() -> Unit>?) {
    onLayoutInvalidatedListener = listener
  }

  override fun setOnLinkPress(listener: Callback<(url: String) -> Unit>?) {
    onLinkPressListener = listener
    textView.onLinkClick = { url -> handleLinkPress(url) }
  }

  override fun setOnLinkMenuAction(listener: Callback<(url: String, id: String) -> Unit>?) {
    onLinkMenuActionListener = listener
  }

  override fun setOnImagePress(listener: Callback<(url: String) -> Unit>?) {
    onImagePressListener = listener
    textView.onImageClick = { url -> onImagePressListener?.callAndForget(url) }
  }

  override fun setOnTaskListItemPress(
    listener: Callback<(index: Double, checked: Boolean, text: String) -> Unit>?,
  ) {
    onTaskListItemPressListener = listener
  }

  override fun setOnBlockSlotsLayout(listener: Callback<(layoutJson: String) -> Unit>?) = Unit

  override fun prewarm(markdown: String, styleJson: String, linksJson: String, width: Double) {
    if (markdown.isEmpty()) return
    val density = AndroidHost.context.resources.displayMetrics.density
    val style = parseStyle(styleJson)
    val links = parseLinkVariants(linksJson)
    renderCached(markdown, styleJson, linksJson, style, links, density, null)
  }

  override fun afterUpdate() {
    nativeState.afterUpdate()
    if (!dirty) return
    dirty = false
    applyRenderedMarkdown()
  }

  private fun handleLinkPress(url: String) {
    val listener = onLinkPressListener
    if (listener != null) {
      listener.callAndForget(url)
      return
    }
    try {
      val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      AndroidHost.context.startActivity(intent)
    } catch (_: Throwable) {}
  }

  /** A long-pressed link's own menu from `linkMenusJson`, else Open and Copy. */
  private fun showLinkMenu(url: String, x: Float, y: Float) {
    val own = parseLinkMenus(linkMenusJson)[url]
    val style = parseStyle(styleJson)
    textView.setOnCreateContextMenuListener { menu, _, _ ->
      if (own != null) {
        for (item in own) {
          menu.add(item.label).apply {
            isEnabled = !item.disabled
            setOnMenuItemClickListener {
              onLinkMenuActionListener?.callAndForget(url, item.id)
              true
            }
          }
        }
      } else {
        menu.add(style.openLinkLabel).setOnMenuItemClickListener {
          handleLinkPress(url)
          true
        }
        menu.add(style.copyLinkLabel).setOnMenuItemClickListener {
          val clipboard =
            textView.context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
          clipboard?.setPrimaryClip(ClipData.newPlainText(url, url))
          true
        }
      }
    }
    textView.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
    textView.showContextMenu(x, y)
  }

  private fun applyRenderedMarkdown() {
    val density = textView.resources.displayMetrics.density
    val style = parseStyle(styleJson)
    val links = parseLinkVariants(linksJson)
    textView.setTextColor(style.bodyColor)
    textView.setTextSize(TypedValue.COMPLEX_UNIT_SP, style.bodyFontSize)
    textView.setLinkTextColor(style.linkColor)
    val selfRef = WeakReference(this)
    val rendered = renderCached(markdown, styleJson, linksJson, style, links, density) {
      mainHandler.post {
        val host = selfRef.get() ?: return@post
        host.onImageBitmapLoaded()
      }
    }
    textView.text = rendered
    textView.invalidateMeasureCache()
    nativeState.layoutNode.markDirty()
  }

  private fun onImageBitmapLoaded() {
    // Evict stale rendered cache entry containing placeholder and re-render with loaded bitmap.
    val density = textView.resources.displayMetrics.density
    val key = cacheKey(styleJson, linksJson, density, markdown)
    renderedCache.remove(key)
    applyRenderedMarkdown()
    onLayoutInvalidatedListener?.callAndForget()
  }

  init {
    nativeState.bind(this)
    textView.onLinkClick = { url -> handleLinkPress(url) }
    textView.onLinkLongClick = { url, x, y -> showLinkMenu(url, x, y) }
    textView.onImageClick = { url -> onImagePressListener?.callAndForget(url) }
  }

  companion object : HybridT3MarkdownViewSpec.Companion {
    private val mainHandler = Handler(Looper.getMainLooper())
    private val styleCache = HashMap<String, MarkdownStyle>(16)
    private val linkVariantCache = LruCache<String, Map<String, LinkVariant>>(64)
    private val renderedCache = LruCache<String, CharSequence>(128)
    private val imageBitmapCache = object : LruCache<String, Bitmap>(16 * 1024 * 1024) {
      override fun sizeOf(key: String, value: Bitmap): Int = value.byteCount
    }
    private val pendingImageWaiters = ConcurrentHashMap<String, MutableList<() -> Unit>>()
    private val imageHttpClient = OkHttpClient()
    private val imageExecutor = Executors.newFixedThreadPool(3) { r ->
      Thread(r, "t3-md-image").apply { isDaemon = true }
    }

    override fun constructor(): HybridT3MarkdownView {
      val textView = MarkdownTextView(AndroidHost.context)
      val measure = LayoutNode.Measure { width, widthMode, _, _ ->
        textView.measureForLayout(width, widthMode)
      }
      return HybridT3MarkdownView(textView, ViewState(textView, measure))
    }

    private fun cacheKey(styleJson: String, linksJson: String, density: Float, markdown: String): String =
      "${styleJson.hashCode()}:${linksJson.hashCode()}:${density.toRawBits()}:$markdown"

    private val linkMenuCache = LruCache<String, Map<String, List<LinkMenuItem>>>(16)

    private fun parseLinkMenus(json: String): Map<String, List<LinkMenuItem>> {
      if (json.isEmpty()) return emptyMap()
      linkMenuCache.get(json)?.let { return it }
      val parsed = try {
        val entries = JSONArray(json)
        val map = HashMap<String, List<LinkMenuItem>>(entries.length())
        for (i in 0 until entries.length()) {
          val entry = entries.optJSONObject(i) ?: continue
          val url = entry.optString("url")
          val values = entry.optJSONArray("items") ?: continue
          val items = ArrayList<LinkMenuItem>(values.length())
          for (j in 0 until values.length()) {
            val value = values.optJSONObject(j) ?: continue
            val id = value.optString("id")
            val label = value.optString("label")
            if (id.isEmpty() || label.isEmpty()) continue
            items.add(LinkMenuItem(id, label, value.optBoolean("disabled", false)))
          }
          if (url.isNotEmpty() && items.isNotEmpty()) map[url] = items
        }
        map
      } catch (_: Throwable) {
        emptyMap()
      }
      linkMenuCache.put(json, parsed)
      return parsed
    }

    private fun parseLinkVariants(json: String): Map<String, LinkVariant> {
      if (json.isBlank()) return emptyMap()
      linkVariantCache.get(json)?.let { return it }
      val parsed = try {
        val arr = JSONArray(json)
        val map = HashMap<String, LinkVariant>(arr.length())
        for (i in 0 until arr.length()) {
          val obj = arr.optJSONObject(i) ?: continue
          val url = obj.optString("url").takeIf { it.isNotEmpty() } ?: continue
          val color = parseCssColor(obj.optString("color"))
          val pillObj = obj.optJSONObject("pill")
          val pill = pillObj?.let { p ->
            LinkPill(
              label = p.optString("label"),
              radiusDp = p.optDouble("radius", 6.0).toFloat(),
              padHDp = p.optDouble("paddingHorizontal", 5.0).toFloat(),
              padVDp = p.optDouble("paddingVertical", 2.0).toFloat(),
            )
          }
          map[url] = LinkVariant(url = url, color = color, pill = pill)
        }
        map
      } catch (_: Throwable) {
        emptyMap()
      }
      linkVariantCache.put(json, parsed)
      return parsed
    }

    private fun parseStyle(json: String): MarkdownStyle {
      if (json.isEmpty()) return MarkdownStyle.DEFAULT
      styleCache[json]?.let { return it }
      val parsed = try {
        val obj = JSONObject(json)
        val bodyColor = parseCssColor(obj.optString("paragraphColor")) ?: Color.DKGRAY
        val strongColor = parseCssColor(obj.optString("strongColor")) ?: bodyColor
        val linkColor = parseCssColor(obj.optString("linkColor")) ?: 0xFF2563EB.toInt()
        val strikeColor = parseCssColor(obj.optString("strikethroughColor")) ?: bodyColor
        val codeColor = parseCssColor(obj.optString("codeColor")) ?: strongColor
        val codeBg = parseCssColor(obj.optString("codeBlockBackgroundColor")) ?: 0x18808080
        val codeText = parseCssColor(obj.optString("codeBlockColor")) ?: bodyColor
        val codeBorder = parseCssColor(obj.optString("codeBlockBorderColor")) ?: 0x33808080
        val quoteColor = parseCssColor(obj.optString("blockquoteColor")) ?: bodyColor
        val quoteBorder = parseCssColor(obj.optString("blockquoteBorderColor")) ?: 0x66808080
        val hrColor = parseCssColor(obj.optString("thematicBreakColor")) ?: 0x33808080
        val bulletColor = parseCssColor(obj.optString("listStyleBulletColor")) ?: bodyColor
        val labels = obj.optJSONObject("labels")
        val syntaxObj = obj.optJSONObject("codeBlockSyntaxColors")
        val syntax = SyntaxColors(
          keyword = parseCssColor(syntaxObj?.optString("keyword")) ?: 0xFFCF222E.toInt(),
          string = parseCssColor(syntaxObj?.optString("string")) ?: 0xFF0A3069.toInt(),
          number = parseCssColor(syntaxObj?.optString("number")) ?: 0xFF0550AE.toInt(),
          comment = parseCssColor(syntaxObj?.optString("comment")) ?: 0xFF6E7781.toInt(),
          type = parseCssColor(syntaxObj?.optString("type")) ?: 0xFF953800.toInt(),
        )
        MarkdownStyle(
          bodyFontSize = obj.optDouble("paragraphFontSize", 16.0).toFloat(),
          bodyLineHeight = obj.optDouble("paragraphLineHeight", 23.0).toFloat(),
          bodyColor = bodyColor,
          strongColor = strongColor,
          linkColor = linkColor,
          linkUnderline = obj.optBoolean("linkUnderline", false),
          strikethroughColor = strikeColor,
          inlineCodeColor = codeColor,
          inlineCodeFontSize = obj.optDouble("codeFontSize", 14.4).toFloat(),
          codeBlockColor = codeText,
          codeBlockBg = codeBg,
          codeBlockBorder = codeBorder,
          codeBlockFontSize = obj.optDouble("codeBlockFontSize", 13.5).toFloat(),
          blockquoteColor = quoteColor,
          blockquoteBorder = quoteBorder,
          hrColor = hrColor,
          bulletColor = bulletColor,
          headingSizes = floatArrayOf(
            obj.optDouble("h1FontSize", 21.0).toFloat(),
            obj.optDouble("h2FontSize", 19.0).toFloat(),
            obj.optDouble("h3FontSize", 17.0).toFloat(),
            obj.optDouble("h4FontSize", 15.0).toFloat(),
            obj.optDouble("h5FontSize", 15.0).toFloat(),
            obj.optDouble("h6FontSize", 15.0).toFloat(),
          ),
          syntax = syntax,
          isDark = isLightColor(bodyColor),
          openLinkLabel = labels?.optString("openLink").orEmpty().ifEmpty { "Open link" },
          copyLinkLabel = labels?.optString("copyLink").orEmpty().ifEmpty { "Copy link" },
        )
      } catch (_: Throwable) {
        MarkdownStyle.DEFAULT
      }
      if (styleCache.size >= 16) styleCache.clear()
      styleCache[json] = parsed
      return parsed
    }

    private fun isLightColor(color: Int): Boolean {
      val lum = 0.299 * Color.red(color) + 0.587 * Color.green(color) + 0.114 * Color.blue(color)
      return lum > 140.0
    }

    private fun parseCssColor(raw: String?): Int? {
      if (raw.isNullOrBlank()) return null
      val text = raw.trim()
      return try {
        when {
          text.length == 9 && text.startsWith("#") -> {
            val rrggbb = text.substring(1, 7)
            val aa = text.substring(7, 9)
            Color.parseColor("#$aa$rrggbb")
          }
          text.startsWith("#") -> Color.parseColor(text)
          else -> null
        }
      } catch (_: IllegalArgumentException) {
        null
      }
    }

    private fun renderCached(
      markdown: String,
      styleJson: String,
      linksJson: String,
      style: MarkdownStyle,
      links: Map<String, LinkVariant>,
      density: Float,
      onImageLoaded: (() -> Unit)?,
    ): CharSequence {
      if (markdown.isEmpty()) return ""
      val key = cacheKey(styleJson, linksJson, density, markdown)
      renderedCache.get(key)?.let { return it }
      val built = renderMarkdown(markdown, style, links, density, onImageLoaded)
      textLinkPattern(linksJson)?.let { linkPlainText(built, it, links, style) }
      renderedCache.put(key, built)
      return built
    }

    private val textLinkPatternCache = LruCache<String, java.util.regex.Pattern>(16)

    /** The document's `textLinkPattern` entry: plain text to link, such as a `$skill` mention. */
    private fun textLinkPattern(linksJson: String): java.util.regex.Pattern? {
      // Checked on the string first: nearly every document has none.
      if (!linksJson.contains("textLinkPattern")) return null
      textLinkPatternCache.get(linksJson)?.let { return it }
      return try {
        val entries = JSONArray(linksJson)
        var source = ""
        for (i in 0 until entries.length()) {
          source = entries.optJSONObject(i)?.optString("textLinkPattern").orEmpty()
          if (source.isNotEmpty()) break
        }
        if (source.isEmpty()) null
        else java.util.regex.Pattern.compile(source).also { textLinkPatternCache.put(linksJson, it) }
      } catch (_: Throwable) {
        null
      }
    }

    /** Links each match that is not already a link, a pill or code; its URL is the matched text. */
    private fun linkPlainText(
      text: SpannableStringBuilder,
      pattern: java.util.regex.Pattern,
      links: Map<String, LinkVariant>,
      style: MarkdownStyle,
    ) {
      val matcher = pattern.matcher(text)
      while (matcher.find()) {
        val start = matcher.start()
        val end = matcher.end()
        if (start == end) continue
        if (
          text.getSpans(start, end, ClickableSpan::class.java).isNotEmpty() ||
            text.getSpans(start, end, ReplacementSpan::class.java).isNotEmpty() ||
            text.getSpans(start, end, TypefaceSpan::class.java).isNotEmpty()
        ) {
          continue
        }
        val url = matcher.group()
        text.setSpan(
          MarkdownLinkSpan(url, links[url]?.color ?: style.linkColor, style.linkUnderline),
          start,
          end,
          Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
        )
      }
    }

    private fun requestImage(url: String, onLoaded: (() -> Unit)?): Bitmap? {
      imageBitmapCache.get(url)?.let { return it }
      if (onLoaded == null) return null
      val shouldFetch: Boolean
      synchronized(pendingImageWaiters) {
        val existing = pendingImageWaiters[url]
        if (existing != null) {
          existing.add(onLoaded)
          shouldFetch = false
        } else {
          pendingImageWaiters[url] = mutableListOf(onLoaded)
          shouldFetch = true
        }
      }
      if (shouldFetch) {
        imageExecutor.execute {
          val bmp = decodeImageFromUrl(url)
          if (bmp != null) imageBitmapCache.put(url, bmp)
          val waiters = synchronized(pendingImageWaiters) {
            pendingImageWaiters.remove(url) ?: emptyList()
          }
          if (bmp != null) {
            for (cb in waiters) cb()
          }
        }
      }
      return null
    }

    private fun decodeImageFromUrl(url: String): Bitmap? {
      return try {
        val bytes = when {
          url.startsWith("data:image/", ignoreCase = true) -> {
            val comma = url.indexOf(',')
            if (comma < 0) {
              null
            } else {
              val meta = url.substring(5, comma)
              val payload = url.substring(comma + 1).substringBefore('#')
              if (meta.contains(";base64", ignoreCase = true)) {
                Base64.decode(Uri.decode(payload), Base64.DEFAULT)
              } else {
                null
              }
            }
          }
          url.startsWith("file://") -> {
            val path = Uri.parse(url).path
            if (path != null) File(path).takeIf { it.isFile }?.readBytes() else null
          }
          url.startsWith("http://") || url.startsWith("https://") -> {
            val req = Request.Builder().url(url).get().build()
            imageHttpClient.newCall(req).execute().use { resp ->
              if (resp.isSuccessful) resp.body?.bytes() else null
            }
          }
          else -> null
        } ?: return null

        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        var sample = 1
        val maxDim = maxOf(bounds.outWidth, bounds.outHeight)
        while (maxDim / (sample * 2) >= 1024) sample *= 2
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample })
      } catch (_: Throwable) {
        null
      }
    }

    private val HEADING_RE = Regex("^(#{1,6})\\s+(.+?)\\s*#*$")
    private val HR_RE = Regex("^(\\s*[-*_]\\s*){3,}$")
    private val UL_RE = Regex("^(\\s*)[-*+]\\s+(.*)$")
    private val OL_RE = Regex("^(\\s*)(\\d+)\\.\\s+(.*)$")
    private val TASK_RE = Regex("^\\[([ xX])]\\s+(.*)$")
    private val TABLE_SEP_RE = Regex("^\\|?(\\s*:?-+:?\\s*\\|)+(\\s*:?-+:?\\s*)?\\|?$")

    private val INLINE_RE = Regex(
      "`([^`]+)`" +
        "|!\\[([^\\]]*)\\]\\((?:<([^>\\n]+)>|([^)\\s]+))(?:\\s+\"[^\"]*\")?\\)" +
        "|\\[([^\\]]+)\\]\\(([^)\\s]+)(?:\\s+\"[^\"]*\")?\\)" +
        "|\\*\\*([^*]+)\\*\\*" +
        "|__([^_]+)__" +
        "|~~([^~]+)~~" +
        "|(?<!\\*)\\*([^*\\n]+)\\*(?!\\*)" +
        "|(?<!_)_([^_\\n]+)_(?!_)" +
        "|(https?://[^\\s<>()]+)",
    )

    private val CODE_TOKEN_RE = Regex(
      "(//[^\\n]*|#[^\\n]*|/\\*[\\s\\S]*?\\*/)" +
        "|(\"([^\"\\\\]|\\\\.)*\"|'([^'\\\\]|\\\\.)*'|`([^`\\\\]|\\\\.)*`)" +
        "|\\b(const|let|var|function|return|if|else|for|while|switch|case|break|continue|import|export|from|default|type|interface|class|extends|implements|new|async|await|try|catch|finally|throw|typeof|instanceof|in|of|as|readonly|private|public|protected|override|fun|val|object|when|true|false|null|undefined|void|def|elif|pass|with|yield|lambda|fn|pub|struct|enum|impl|match|mut|ref|use|mod)\\b" +
        "|\\b(0x[0-9a-fA-F]+|\\d+(?:\\.\\d+)?)\\b" +
        "|\\b([A-Z][A-Za-z0-9_]+)\\b",
    )

    private fun renderMarkdown(
      raw: String,
      style: MarkdownStyle,
      links: Map<String, LinkVariant>,
      density: Float,
      onImageLoaded: (() -> Unit)?,
    ): SpannableStringBuilder {
      val sb = SpannableStringBuilder()
      val lines = raw.replace("\r\n", "\n").split("\n")
      val lineHeightPx = ceil(style.bodyLineHeight * density).toInt()
      val dp = { v: Float -> (v * density).roundToInt() }
      var i = 0

      fun appendBlockBreak() {
        if (sb.isNotEmpty() && sb[sb.length - 1] != '\n') sb.append('\n')
        if (sb.isNotEmpty()) sb.append('\n')
      }

      while (i < lines.size) {
        val line = lines[i]
        val trimmed = line.trim()

        if (trimmed.isEmpty()) {
          i++
          continue
        }

        // Fenced code block
        if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
          val fenceChar = trimmed[0]
          val fenceLength = trimmed.takeWhile { it == fenceChar }.length
          val langHint = trimmed.substring(fenceLength).trim().split(Regex("\\s+")).firstOrNull().orEmpty()
          val codeLines = ArrayList<String>()
          i++
          // CommonMark: a closing fence has no info string and is at least as long as the opener.
          fun isClosingFence(candidate: String) =
            candidate.length >= fenceLength && candidate.all { it == fenceChar }
          while (i < lines.size && !isClosingFence(lines[i].trim())) {
            codeLines.add(lines[i])
            i++
          }
          if (i < lines.size) i++
          appendBlockBreak()
          val codeStart = sb.length
          val codeBody = codeLines.joinToString("\n").ifEmpty { " " }
          sb.append(codeBody)
          val codeEnd = sb.length
          sb.setSpan(TypefaceSpan("monospace"), codeStart, codeEnd, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
          sb.setSpan(
            AbsoluteSizeSpan((style.codeBlockFontSize * density).roundToInt(), false),
            codeStart,
            codeEnd,
            Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
          )
          sb.setSpan(
            ForegroundColorSpan(style.codeBlockColor),
            codeStart,
            codeEnd,
            Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
          )
          sb.setSpan(
            LeadingMarginSpan.Standard(dp(10f), dp(10f)),
            codeStart,
            codeEnd,
            Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
          )
          sb.setSpan(
            CodeBlockBackgroundSpan(style.codeBlockBg, style.codeBlockBorder, dp(8f).toFloat()),
            codeStart,
            codeEnd,
            Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
          )
          applySyntaxHighlight(sb, codeStart, codeBody, langHint, style)
          continue
        }

        // Thematic break
        if (HR_RE.matches(trimmed)) {
          appendBlockBreak()
          val start = sb.length
          sb.append(" ")
          sb.setSpan(
            DividerSpan(style.hrColor, dp(1f).coerceAtLeast(1)),
            start,
            sb.length,
            Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
          )
          i++
          continue
        }

        // Heading
        val heading = HEADING_RE.matchEntire(trimmed)
        if (heading != null) {
          appendBlockBreak()
          val level = heading.groupValues[1].length.coerceIn(1, 6)
          val content = heading.groupValues[2]
          val start = sb.length
          appendInline(sb, content, style, links, density, onImageLoaded)
          val end = sb.length
          val sizePx = (style.headingSizes[level - 1] * density).roundToInt()
          sb.setSpan(AbsoluteSizeSpan(sizePx, false), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
          sb.setSpan(StyleSpan(Typeface.BOLD), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
          sb.setSpan(ForegroundColorSpan(style.strongColor), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
          i++
          continue
        }

        // Blockquote
        if (trimmed.startsWith(">")) {
          appendBlockBreak()
          val quoteStart = sb.length
          var first = true
          while (i < lines.size && lines[i].trim().startsWith(">")) {
            val body = lines[i].trim().removePrefix(">").removePrefix(" ")
            if (!first) sb.append('\n')
            first = false
            appendInline(sb, body, style, links, density, onImageLoaded)
            i++
          }
          val quoteEnd = sb.length
          sb.setSpan(ForegroundColorSpan(style.blockquoteColor), quoteStart, quoteEnd, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
          sb.setSpan(
            LeadingMarginSpan.Standard(dp(14f), dp(14f)),
            quoteStart,
            quoteEnd,
            Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
          )
          sb.setSpan(
            QuoteBarSpan(style.blockquoteBorder, dp(2.5f).coerceAtLeast(2)),
            quoteStart,
            quoteEnd,
            Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
          )
          continue
        }

        // Markdown table
        if (
          trimmed.contains("|") &&
            i + 1 < lines.size &&
            TABLE_SEP_RE.matches(lines[i + 1].trim())
        ) {
          appendBlockBreak()
          val headerCells = splitTableRow(trimmed)
          val rows = ArrayList<List<String>>()
          i += 2
          while (i < lines.size && lines[i].trim().contains("|") && lines[i].trim().isNotEmpty()) {
            rows.add(splitTableRow(lines[i].trim()))
            i++
          }
          val start = sb.length
          headerCells.forEachIndexed { idx, cell ->
            if (idx > 0) sb.append("  ·  ")
            val cStart = sb.length
            appendInline(sb, cell, style, links, density, onImageLoaded)
            sb.setSpan(StyleSpan(Typeface.BOLD), cStart, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            sb.setSpan(ForegroundColorSpan(style.strongColor), cStart, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
          }
          for (row in rows) {
            sb.append('\n')
            row.forEachIndexed { idx, cell ->
              if (idx > 0) sb.append("  ·  ")
              appendInline(sb, cell, style, links, density, onImageLoaded)
            }
          }
          sb.setSpan(
            AbsoluteSizeSpan(((style.bodyFontSize - 1.5f) * density).roundToInt(), false),
            start,
            sb.length,
            Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
          )
          continue
        }

        // Unordered or ordered list block
        val ulMatch = UL_RE.matchEntire(line)
        val olMatch = OL_RE.matchEntire(line)
        if (ulMatch != null || olMatch != null) {
          appendBlockBreak()
          var first = true
          while (i < lines.size) {
            val cur = lines[i]
            val u = UL_RE.matchEntire(cur)
            val o = if (u == null) OL_RE.matchEntire(cur) else null
            if (u == null && o == null) break
            if (!first) sb.append('\n')
            first = false
            val itemStart = sb.length
            val indentDepth = ((u?.groupValues?.get(1) ?: o?.groupValues?.get(1) ?: "").length / 2).coerceAtMost(4)
            val baseMargin = dp((16 + indentDepth * 14).toFloat())
            val bodyRaw = u?.groupValues?.get(2) ?: o?.groupValues?.get(3) ?: ""
            val task = if (u != null) TASK_RE.matchEntire(bodyRaw) else null
            val marker = when {
              task != null -> if (task.groupValues[1].equals("x", true)) "☑ " else "☐ "
              u != null -> "• "
              else -> "${o!!.groupValues[2]}. "
            }
            val body = task?.groupValues?.get(2) ?: bodyRaw
            sb.append(marker)
            sb.setSpan(
              ForegroundColorSpan(style.bulletColor),
              itemStart,
              itemStart + marker.length,
              Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
            )
            appendInline(sb, body, style, links, density, onImageLoaded)
            sb.setSpan(
              LeadingMarginSpan.Standard(dp((indentDepth * 14).toFloat()), baseMargin),
              itemStart,
              sb.length,
              Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
            )
            i++
          }
          continue
        }

        // Paragraph
        appendBlockBreak()
        val paraStart = sb.length
        var first = true
        while (i < lines.size) {
          val cur = lines[i]
          val curTrim = cur.trim()
          if (
            curTrim.isEmpty() ||
              curTrim.startsWith("```") ||
              curTrim.startsWith("~~~") ||
              curTrim.startsWith(">") ||
              HEADING_RE.matches(curTrim) ||
              HR_RE.matches(curTrim) ||
              UL_RE.matches(cur) ||
              OL_RE.matches(cur)
          ) {
            break
          }
          if (!first) sb.append('\n')
          first = false
          appendInline(sb, cur, style, links, density, onImageLoaded)
          i++
        }
        if (sb.length > paraStart) {
          sb.setSpan(
            SimpleLineHeightSpan(lineHeightPx),
            paraStart,
            sb.length,
            Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
          )
        }
      }

      return sb
    }

    private fun splitTableRow(line: String): List<String> {
      val trimmed = line.trim().removePrefix("|").removeSuffix("|")
      return trimmed.split("|").map { it.trim() }
    }

    private fun appendInline(
      sb: SpannableStringBuilder,
      input: String,
      style: MarkdownStyle,
      links: Map<String, LinkVariant>,
      density: Float,
      onImageLoaded: (() -> Unit)?,
    ) {
      var cursor = 0
      for (match in INLINE_RE.findAll(input)) {
        if (match.range.first > cursor) {
          sb.append(input, cursor, match.range.first)
        }
        val codeText = match.groups[1]?.value
        val imgAlt = match.groups[2]?.value
        val imgUrl = match.groups[3]?.value ?: match.groups[4]?.value
        val linkLabel = match.groups[5]?.value
        val linkUrl = match.groups[6]?.value
        val boldA = match.groups[7]?.value
        val boldB = match.groups[8]?.value
        val strike = match.groups[9]?.value
        val italicA = match.groups[10]?.value
        val italicB = match.groups[11]?.value
        val bareUrl = match.groups[12]?.value

        val start = sb.length
        when {
          codeText != null -> {
            val variant = links[codeText]
            if (variant?.pill != null) {
              val label = variant.pill.label.ifEmpty { codeText }
              sb.append(label)
              val end = sb.length
              sb.setSpan(
                MarkdownPillLinkSpan(
                  url = variant.url,
                  label = label,
                  color = variant.color ?: style.linkColor,
                  radiusPx = variant.pill.radiusDp * density,
                  padHPx = variant.pill.padHDp * density,
                  padVPx = variant.pill.padVDp * density,
                  density = density,
                ),
                start,
                end,
                Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
              )
            } else {
              sb.append(' ').append(codeText).append(' ')
              val end = sb.length
              sb.setSpan(TypefaceSpan("monospace"), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
              sb.setSpan(
                AbsoluteSizeSpan((style.inlineCodeFontSize * density).roundToInt(), false),
                start,
                end,
                Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
              )
              sb.setSpan(ForegroundColorSpan(style.inlineCodeColor), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
              sb.setSpan(BackgroundColorSpan(style.codeBlockBg), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            }
          }
          imgUrl != null -> {
            val bitmap = requestImage(imgUrl, onImageLoaded)
            val placeholder = imgAlt?.takeIf { it.isNotEmpty() } ?: "image"
            sb.append("\uFFFC")
            val end = sb.length
            sb.setSpan(
              MarkdownImageSpan(
                url = imgUrl,
                alt = placeholder,
                bitmap = bitmap,
                maxWidthPx = 280f * density,
                maxHeightPx = 220f * density,
                density = density,
                placeholderBg = style.codeBlockBg,
                placeholderFg = style.blockquoteColor,
              ),
              start,
              end,
              Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
            )
          }
          linkLabel != null && linkUrl != null -> {
            val variant = links[linkUrl]
            if (variant?.pill != null) {
              val label = variant.pill.label.ifEmpty { linkLabel }
              sb.append(label)
              val end = sb.length
              sb.setSpan(
                MarkdownPillLinkSpan(
                  url = linkUrl,
                  label = label,
                  color = variant.color ?: style.linkColor,
                  radiusPx = variant.pill.radiusDp * density,
                  padHPx = variant.pill.padHDp * density,
                  padVPx = variant.pill.padVDp * density,
                  density = density,
                ),
                start,
                end,
                Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
              )
            } else {
              sb.append(linkLabel)
              val end = sb.length
              sb.setSpan(
                MarkdownLinkSpan(linkUrl, variant?.color ?: style.linkColor, style.linkUnderline),
                start,
                end,
                Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
              )
            }
          }
          boldA != null || boldB != null -> {
            val inner = boldA ?: boldB!!
            appendInline(sb, inner, style, links, density, onImageLoaded)
            val end = sb.length
            sb.setSpan(StyleSpan(Typeface.BOLD), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            sb.setSpan(ForegroundColorSpan(style.strongColor), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
          }
          strike != null -> {
            sb.append(strike)
            val end = sb.length
            sb.setSpan(StrikethroughSpan(), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            sb.setSpan(ForegroundColorSpan(style.strikethroughColor), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
          }
          italicA != null || italicB != null -> {
            val inner = italicA ?: italicB!!
            appendInline(sb, inner, style, links, density, onImageLoaded)
            val end = sb.length
            sb.setSpan(StyleSpan(Typeface.ITALIC), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
          }
          bareUrl != null -> {
            val cleaned = bareUrl.trimEnd('.', ',', ';', ':', ')', ']')
            val trailing = bareUrl.substring(cleaned.length)
            val variant = links[cleaned]
            sb.append(cleaned)
            sb.setSpan(
              MarkdownLinkSpan(cleaned, variant?.color ?: style.linkColor, style.linkUnderline),
              start,
              sb.length,
              Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
            )
            if (trailing.isNotEmpty()) sb.append(trailing)
          }
        }
        cursor = match.range.last + 1
      }
      if (cursor < input.length) {
        sb.append(input, cursor, input.length)
      }
    }

    private fun applySyntaxHighlight(
      sb: SpannableStringBuilder,
      offset: Int,
      code: String,
      langHint: String,
      style: MarkdownStyle,
    ) {
      if (code.length > 16_384) return
      val langId = languageIdForFence(langHint)
      if (langId > 0) {
        val records = T3HighlightsNative.tokenize(code, langId)
        if (records != null && records.size >= 2) {
          val palette = if (style.isDark) PIERRE_DARK_COLORS else PIERRE_LIGHT_COLORS
          val styles = if (style.isDark) PIERRE_DARK_FONT_STYLES else PIERRE_LIGHT_FONT_STYLES
          var pos = 0
          var idx = 0
          while (idx + 1 < records.size) {
            val tokenEnd = records[idx]
            val tokenId = records[idx + 1]
            idx += 2
            if (tokenId == -1) {
              // 0xffffffff line-end sentinel
              pos = tokenEnd
              continue
            }
            if (tokenEnd <= pos || tokenEnd > code.length) {
              if (tokenEnd > pos) pos = tokenEnd.coerceAtMost(code.length)
              continue
            }
            val color = if (tokenId in palette.indices) palette[tokenId] else palette[0]
            if (tokenId != 0) {
              sb.setSpan(
                ForegroundColorSpan(color),
                offset + pos,
                offset + tokenEnd,
                Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
              )
              val fontStyle = if (tokenId in styles.indices) styles[tokenId] else 0
              if (fontStyle != 0) {
                val androidStyle = (if (fontStyle and 2 != 0) Typeface.BOLD else 0) or
                  (if (fontStyle and 1 != 0) Typeface.ITALIC else 0)
                if (androidStyle != 0) {
                  sb.setSpan(
                    StyleSpan(androidStyle),
                    offset + pos,
                    offset + tokenEnd,
                    Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
                  )
                }
              }
            }
            pos = tokenEnd
          }
          return
        }
      }
      // Regex fallback for unlisted/unknown languages.
      val colors = style.syntax
      for (match in CODE_TOKEN_RE.findAll(code)) {
        val color = when {
          match.groups[1] != null -> colors.comment
          match.groups[2] != null -> colors.string
          match.groups[6] != null -> colors.keyword
          match.groups[7] != null -> colors.number
          match.groups[8] != null -> colors.type
          else -> continue
        }
        sb.setSpan(
          ForegroundColorSpan(color),
          offset + match.range.first,
          offset + match.range.last + 1,
          Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
        )
      }
    }

    private fun languageIdForFence(hint: String): Int {
      val key = hint.trim().lowercase(Locale.ROOT)
      if (key.isEmpty()) return 0
      return FENCE_LANGUAGE_IDS[key] ?: 0
    }

    private val FENCE_LANGUAGE_IDS = mapOf(
      "bash" to 11, "sh" to 11, "shell" to 11, "zsh" to 11,
      "c" to 16, "h" to 16,
      "cmake" to 19,
      "c++" to 25, "cc" to 25, "cpp" to 25, "cxx" to 25, "hpp" to 25,
      "c#" to 26, "cs" to 26, "csharp" to 26,
      "css" to 27, "postcss" to 27,
      "dart" to 32,
      "diff" to 34,
      "docker" to 35, "dockerfile" to 35,
      "dotenv" to 36, "env" to 36,
      "elixir" to 37,
      "go" to 52, "golang" to 52,
      "graphql" to 53,
      "gradle" to 55, "groovy" to 55,
      "html" to 62,
      "ini" to 64,
      "java" to 65,
      "javascript" to 67, "js" to 67,
      "json" to 68, "jsonc" to 68,
      "jsx" to 72,
      "kotlin" to 76, "kt" to 76, "kts" to 76,
      "lua" to 84,
      "make" to 86, "makefile" to 86,
      "markdown" to 87, "md" to 87,
      "nix" to 94,
      "perl" to 100,
      "php" to 101,
      "prisma" to 106,
      "proto" to 109, "protobuf" to 109,
      "py" to 112, "python" to 112,
      "r" to 114,
      "rb" to 119, "ruby" to 119,
      "rs" to 120, "rust" to 120,
      "scala" to 123,
      "scss" to 124,
      "sql" to 128,
      "svelte" to 131,
      "swift" to 132,
      "hcl" to 134, "terraform" to 134, "tf" to 134,
      "toml" to 135,
      "ts" to 136, "typescript" to 136,
      "tsx" to 139,
      "vue" to 146,
      "xml" to 150,
      "yaml" to 151, "yml" to 151,
      "zig" to 152,
    )

    // Exact @pierre/highlights token palette (matching src/lib/highlights.generated.ts).
    private val PIERRE_LIGHT_COLORS = intArrayOf(
      0xFF0A0A0A.toInt(), 0xFF18A46C.toInt(), 0xFF18A46C.toInt(), 0xFF1CA1C7.toInt(),
      0xFF737373.toInt(), 0xFF737373.toInt(), 0xFFD5A910.toInt(), 0xFFD5A910.toInt(),
      0xFFA631BE.toInt(), 0xFFD52C36.toInt(), 0xFF18A46C.toInt(), 0xFF0A0A0A.toInt(),
      0xFF0A0A0A.toInt(), 0xFF0A0A0A.toInt(), 0xFF693ACF.toInt(), 0xFF693ACF.toInt(),
      0xFF693ACF.toInt(), 0xFFD32A61.toInt(), 0xFFD32A61.toInt(), 0xFFD32A61.toInt(),
      0xFFD32A61.toInt(), 0xFF08C0EF.toInt(), 0xFFD5901C.toInt(), 0xFFD5901C.toInt(),
      0xFF1CA1C7.toInt(), 0xFF08C0EF.toInt(), 0xFF8A8A8A.toInt(), 0xFFD32A61.toInt(),
      0xFF009FFF.toInt(), 0xFFD47628.toInt(), 0xFFD47628.toInt(), 0xFF636363.toInt(),
      0xFF636363.toInt(), 0xFF636363.toInt(), 0xFF636363.toInt(), 0xFF636363.toInt(),
      0xFF636363.toInt(), 0xFF636363.toInt(), 0xFF636363.toInt(), 0xFF636363.toInt(),
      0xFFD32A61.toInt(), 0xFFD5512F.toInt(), 0xFF18A46C.toInt(), 0xFF693ACF.toInt(),
      0xFF199F43.toInt(), 0xFF16A994.toInt(), 0xFF17A5AF.toInt(), 0xFF16A994.toInt(),
      0xFFD5A910.toInt(), 0xFFD5512F.toInt(), 0xFFD5512F.toInt(), 0xFFD5512F.toInt(),
      0xFF0A0A0A.toInt(), 0xFF199F43.toInt(), 0xFFD5512F.toInt(), 0xFFA631BE.toInt(),
      0xFFA631BE.toInt(), 0xFFA631BE.toInt(), 0xFFD47628.toInt(), 0xFF636363.toInt(),
      0xFFD5901C.toInt(), 0xFFA631BE.toInt(), 0xFF737373.toInt(), 0xFFD32A61.toInt(),
      0xFF009FFF.toInt(), 0xFFD32A61.toInt(), 0xFF08C0EF.toInt(), 0xFFA631BE.toInt(),
      0xFFA631BE.toInt(), 0xFFD47628.toInt(), 0xFFD5A910.toInt(), 0xFF0A0A0A.toInt(),
      0xFF0A0A0A.toInt(),
    )

    private val PIERRE_LIGHT_FONT_STYLES = IntArray(73) { i ->
      when (i) {
        12, 26 -> 1
        13, 54 -> 2
        else -> 0
      }
    }

    private val PIERRE_DARK_COLORS = intArrayOf(
      0xFFFAFAFA.toInt(), 0xFF60D199.toInt(), 0xFF60D199.toInt(), 0xFF68CDF2.toInt(),
      0xFF737373.toInt(), 0xFF737373.toInt(), 0xFFFFD452.toInt(), 0xFFFFD452.toInt(),
      0xFFD568EA.toInt(), 0xFFFF2E3F.toInt(), 0xFF07C480.toInt(), 0xFFFAFAFA.toInt(),
      0xFFFAFAFA.toInt(), 0xFFFAFAFA.toInt(), 0xFF9D6AFB.toInt(), 0xFF9D6AFB.toInt(),
      0xFF9D6AFB.toInt(), 0xFFFF678D.toInt(), 0xFFFF678D.toInt(), 0xFFFF678D.toInt(),
      0xFFFF678D.toInt(), 0xFF08C0EF.toInt(), 0xFFFFAB16.toInt(), 0xFFFFAB16.toInt(),
      0xFF68CDF2.toInt(), 0xFF08C0EF.toInt(), 0xFF636363.toInt(), 0xFFFF678D.toInt(),
      0xFF009FFF.toInt(), 0xFFFFA359.toInt(), 0xFFFFA359.toInt(), 0xFF636363.toInt(),
      0xFF636363.toInt(), 0xFF636363.toInt(), 0xFF636363.toInt(), 0xFF636363.toInt(),
      0xFF636363.toInt(), 0xFF636363.toInt(), 0xFF636363.toInt(), 0xFF636363.toInt(),
      0xFFFF678D.toInt(), 0xFFFF855E.toInt(), 0xFF60D199.toInt(), 0xFF9D6AFB.toInt(),
      0xFF5ECC71.toInt(), 0xFF61D5C0.toInt(), 0xFF64D1DB.toInt(), 0xFF61D5C0.toInt(),
      0xFFFFD452.toInt(), 0xFFFF855E.toInt(), 0xFFFF855E.toInt(), 0xFFFF855E.toInt(),
      0xFFFAFAFA.toInt(), 0xFF5ECC71.toInt(), 0xFFFF855E.toInt(), 0xFFD568EA.toInt(),
      0xFFD568EA.toInt(), 0xFFD568EA.toInt(), 0xFFFFA359.toInt(), 0xFFA3A3A3.toInt(),
      0xFFFFAB16.toInt(), 0xFFD568EA.toInt(), 0xFF737373.toInt(), 0xFFFF678D.toInt(),
      0xFF009FFF.toInt(), 0xFFFF678D.toInt(), 0xFF08C0EF.toInt(), 0xFFD568EA.toInt(),
      0xFFD568EA.toInt(), 0xFFFFA359.toInt(), 0xFFFFD452.toInt(), 0xFFFAFAFA.toInt(),
      0xFFFAFAFA.toInt(),
    )

    private val PIERRE_DARK_FONT_STYLES = PIERRE_LIGHT_FONT_STYLES
  }
}

private data class LinkPill(
  val label: String,
  val radiusDp: Float,
  val padHDp: Float,
  val padVDp: Float,
)

private data class LinkMenuItem(val id: String, val label: String, val disabled: Boolean)

private data class LinkVariant(
  val url: String,
  val color: Int?,
  val pill: LinkPill?,
)

private data class SyntaxColors(
  val keyword: Int = 0xFFCF222E.toInt(),
  val string: Int = 0xFF0A3069.toInt(),
  val number: Int = 0xFF0550AE.toInt(),
  val comment: Int = 0xFF6E7781.toInt(),
  val type: Int = 0xFF953800.toInt(),
)

private data class MarkdownStyle(
  val bodyFontSize: Float = 16f,
  val bodyLineHeight: Float = 23f,
  val bodyColor: Int = 0xFF18181B.toInt(),
  val strongColor: Int = 0xFF09090B.toInt(),
  val linkColor: Int = 0xFF2563EB.toInt(),
  val linkUnderline: Boolean = false,
  val strikethroughColor: Int = 0xFF71717A.toInt(),
  val inlineCodeColor: Int = 0xFF27272A.toInt(),
  val inlineCodeFontSize: Float = 14.4f,
  val codeBlockColor: Int = 0xFF18181B.toInt(),
  val codeBlockBg: Int = 0xFFF4F4F5.toInt(),
  val codeBlockBorder: Int = 0xFFE4E4E7.toInt(),
  val codeBlockFontSize: Float = 13.5f,
  val blockquoteColor: Int = 0xFF52525B.toInt(),
  val blockquoteBorder: Int = 0xFFD4D4D8.toInt(),
  val hrColor: Int = 0xFFE4E4E7.toInt(),
  val bulletColor: Int = 0xFF52525B.toInt(),
  val headingSizes: FloatArray = floatArrayOf(21f, 19f, 17f, 15f, 15f, 15f),
  val syntax: SyntaxColors = SyntaxColors(),
  val isDark: Boolean = false,
  val openLinkLabel: String = "Open link",
  val copyLinkLabel: String = "Copy link",
) {
  companion object {
    val DEFAULT = MarkdownStyle()
  }
}

private class MarkdownLinkSpan(
  val url: String,
  private val color: Int,
  private val underline: Boolean,
) : ClickableSpan() {
  override fun onClick(widget: View) {
    (widget as? MarkdownTextView)?.onLinkClick?.invoke(url)
  }

  override fun updateDrawState(ds: TextPaint) {
    ds.color = color
    ds.isUnderlineText = underline
  }
}

private class MarkdownPillLinkSpan(
  val url: String,
  private val label: String,
  private val color: Int,
  private val radiusPx: Float,
  private val padHPx: Float,
  private val padVPx: Float,
  private val density: Float,
) : ReplacementSpan() {
  private val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.argb(26, Color.red(this@MarkdownPillLinkSpan.color), Color.green(this@MarkdownPillLinkSpan.color), Color.blue(this@MarkdownPillLinkSpan.color))
  }
  private val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.STROKE
    strokeWidth = 1f * density
    color = Color.argb(60, Color.red(this@MarkdownPillLinkSpan.color), Color.green(this@MarkdownPillLinkSpan.color), Color.blue(this@MarkdownPillLinkSpan.color))
  }
  private val textPaint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
    typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
    color = this@MarkdownPillLinkSpan.color
  }

  override fun getSize(
    paint: Paint,
    text: CharSequence?,
    start: Int,
    end: Int,
    fm: Paint.FontMetricsInt?,
  ): Int {
    textPaint.textSize = paint.textSize * 0.90f
    return ceil(textPaint.measureText(label) + padHPx * 2f + 2f * density).toInt()
  }

  override fun draw(
    canvas: Canvas,
    text: CharSequence?,
    start: Int,
    end: Int,
    x: Float,
    top: Int,
    y: Int,
    bottom: Int,
    paint: Paint,
  ) {
    textPaint.textSize = paint.textSize * 0.90f
    val w = textPaint.measureText(label) + padHPx * 2f
    val metrics = textPaint.fontMetrics
    val rect = RectF(x, y + metrics.ascent - padVPx, x + w, y + metrics.descent + padVPx)
    canvas.drawRoundRect(rect, radiusPx, radiusPx, bgPaint)
    canvas.drawRoundRect(rect, radiusPx, radiusPx, borderPaint)
    canvas.drawText(label, x + padHPx, y.toFloat(), textPaint)
  }
}

private class MarkdownImageSpan(
  val url: String,
  private val alt: String,
  private val bitmap: Bitmap?,
  private val maxWidthPx: Float,
  private val maxHeightPx: Float,
  private val density: Float,
  private val placeholderBg: Int,
  private val placeholderFg: Int,
) : ReplacementSpan() {
  private val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = placeholderBg }
  private val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = placeholderFg
    textSize = 12f * density
  }

  private fun displaySize(): Pair<Int, Int> {
    val bmp = bitmap
    if (bmp == null || bmp.isRecycled || bmp.width <= 0 || bmp.height <= 0) {
      return (160f * density).roundToInt() to (40f * density).roundToInt()
    }
    val scale = min(1f, min(maxWidthPx / bmp.width, maxHeightPx / bmp.height))
    val w = (bmp.width * scale).roundToInt().coerceAtLeast(1)
    val h = (bmp.height * scale).roundToInt().coerceAtLeast(1)
    return w to h
  }

  override fun getSize(
    paint: Paint,
    text: CharSequence?,
    start: Int,
    end: Int,
    fm: Paint.FontMetricsInt?,
  ): Int {
    val (w, h) = displaySize()
    if (fm != null) {
      val pad = (4f * density).roundToInt()
      fm.ascent = -(h + pad)
      fm.top = fm.ascent
      fm.descent = pad
      fm.bottom = pad
    }
    return w
  }

  override fun draw(
    canvas: Canvas,
    text: CharSequence?,
    start: Int,
    end: Int,
    x: Float,
    top: Int,
    y: Int,
    bottom: Int,
    paint: Paint,
  ) {
    val (w, h) = displaySize()
    val drawTop = (y - h).toFloat()
    val bmp = bitmap
    if (bmp != null && !bmp.isRecycled) {
      val dst = Rect(x.toInt(), drawTop.toInt(), (x + w).toInt(), y)
      canvas.drawBitmap(bmp, null, dst, paint)
    } else {
      val rect = RectF(x, drawTop, x + w, y.toFloat())
      canvas.drawRoundRect(rect, 8f * density, 8f * density, bgPaint)
      val label = alt.take(24)
      val baseline = rect.centerY() - (textPaint.ascent() + textPaint.descent()) / 2f
      canvas.drawText(label, x + 10f * density, baseline, textPaint)
    }
  }
}

private class CodeBlockBackgroundSpan(
  private val bgColor: Int,
  private val borderColor: Int,
  private val radius: Float,
) : LineBackgroundSpan {
  private val rect = RectF()

  override fun drawBackground(
    canvas: Canvas,
    paint: Paint,
    left: Int,
    right: Int,
    top: Int,
    baseline: Int,
    bottom: Int,
    text: CharSequence,
    start: Int,
    end: Int,
    lineNumber: Int,
  ) {
    val oldColor = paint.color
    val oldStyle = paint.style
    paint.style = Paint.Style.FILL
    paint.color = bgColor
    rect.set(left.toFloat(), top.toFloat(), right.toFloat(), bottom.toFloat())
    canvas.drawRect(rect, paint)
    paint.color = borderColor
    paint.strokeWidth = 1f
    canvas.drawLine(left.toFloat(), top.toFloat(), left.toFloat(), bottom.toFloat(), paint)
    canvas.drawLine(right.toFloat() - 1f, top.toFloat(), right.toFloat() - 1f, bottom.toFloat(), paint)
    paint.color = oldColor
    paint.style = oldStyle
  }
}

private class QuoteBarSpan(
  private val color: Int,
  private val barWidth: Int,
) : LineBackgroundSpan {
  override fun drawBackground(
    canvas: Canvas,
    paint: Paint,
    left: Int,
    right: Int,
    top: Int,
    baseline: Int,
    bottom: Int,
    text: CharSequence,
    start: Int,
    end: Int,
    lineNumber: Int,
  ) {
    val oldColor = paint.color
    val oldStyle = paint.style
    paint.style = Paint.Style.FILL
    paint.color = color
    canvas.drawRect(left.toFloat(), top.toFloat(), (left + barWidth).toFloat(), bottom.toFloat(), paint)
    paint.color = oldColor
    paint.style = oldStyle
  }
}

private class DividerSpan(
  private val color: Int,
  private val heightPx: Int,
) : LineBackgroundSpan {
  override fun drawBackground(
    canvas: Canvas,
    paint: Paint,
    left: Int,
    right: Int,
    top: Int,
    baseline: Int,
    bottom: Int,
    text: CharSequence,
    start: Int,
    end: Int,
    lineNumber: Int,
  ) {
    val oldColor = paint.color
    paint.color = color
    val cy = (top + bottom) / 2f
    canvas.drawRect(left.toFloat(), cy, right.toFloat(), cy + heightPx, paint)
    paint.color = oldColor
  }
}

private class SimpleLineHeightSpan(private val targetHeight: Int) : LineHeightSpan {
  override fun chooseHeight(
    text: CharSequence,
    start: Int,
    end: Int,
    spanstartv: Int,
    lineHeight: Int,
    fm: Paint.FontMetricsInt,
  ) {
    val current = fm.descent - fm.ascent
    if (current <= 0 || current >= targetHeight) return
    val extra = targetHeight - current
    val topExtra = extra / 2
    val bottomExtra = extra - topExtra
    fm.ascent -= topExtra
    fm.top -= topExtra
    fm.descent += bottomExtra
    fm.bottom += bottomExtra
  }
}

private class MarkdownTextView(context: android.content.Context) : TextView(context) {
  var onLinkClick: ((String) -> Unit)? = null
  var onLinkLongClick: ((url: String, x: Float, y: Float) -> Unit)? = null
  var onImageClick: ((String) -> Unit)? = null
  private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
  private var downX = 0f
  private var downY = 0f
  private var activeLinkUrl: String? = null
  private var activeImageUrl: String? = null
  // Armed only while a finger rests on a link; a move past the slop, a lift or a cancel disarms it.
  private val linkLongPress = Runnable {
    val url = activeLinkUrl ?: return@Runnable
    activeLinkUrl = null
    onLinkLongClick?.invoke(url, downX, downY)
  }

  private var cachedWidth = Float.NaN
  private var cachedWidthMode = -1
  private var cachedPacked = 0L

  init {
    textSize = 16f
    includeFontPadding = false
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      breakStrategy = Layout.BREAK_STRATEGY_SIMPLE
    }
  }

  override fun onDetachedFromWindow() {
    removeCallbacks(linkLongPress)
    activeLinkUrl = null
    super.onDetachedFromWindow()
  }

  fun invalidateMeasureCache() {
    cachedWidth = Float.NaN
    cachedWidthMode = -1
  }

  fun measureForLayout(width: Float, widthMode: Int): Long {
    val normalizedW = if (widthMode == 0 || !width.isFinite()) -1f else width
    if (cachedWidth == normalizedW && cachedWidthMode == widthMode) return cachedPacked
    val density = resources.displayMetrics.density
    val widthSpec = when (widthMode) {
      0 -> MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED)
      1 -> MeasureSpec.makeMeasureSpec(ceil(width * density).toInt().coerceAtLeast(0), MeasureSpec.EXACTLY)
      else -> MeasureSpec.makeMeasureSpec(
        if (width.isFinite()) ceil(width * density).toInt().coerceAtLeast(0) else Int.MAX_VALUE / 2,
        MeasureSpec.AT_MOST,
      )
    }
    measure(widthSpec, MeasureSpec.makeMeasureSpec(0, MeasureSpec.UNSPECIFIED))
    val rawW = measuredWidth
    val paddedW = if (widthMode != 1 && rawW > 0) rawW + 1 else rawW
    var wDp = paddedW / density
    if (widthMode == 2 && width.isFinite() && wDp > width) wDp = width
    val hDp = measuredHeight / density
    val packed = (wDp.toRawBits().toLong() shl 32) or (hDp.toRawBits().toLong() and 0xffffffffL)
    cachedWidth = normalizedW
    cachedWidthMode = widthMode
    cachedPacked = packed
    return packed
  }

  override fun onTouchEvent(event: MotionEvent): Boolean {
    // `Spanned`, not `Spannable`: a TextView keeps the text it is given as a read-only SpannedString,
    // so asking for the mutable kind found nothing and no link or image was ever pressed.
    val spanned = text as? Spanned ?: return false
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        downX = event.x
        downY = event.y
        val (linkUrl, imgUrl) = findTargetAt(spanned, event.x, event.y)
        activeLinkUrl = linkUrl
        activeImageUrl = imgUrl
        removeCallbacks(linkLongPress)
        if (linkUrl != null) {
          postDelayed(linkLongPress, ViewConfiguration.getLongPressTimeout().toLong())
        }
        return linkUrl != null || imgUrl != null
      }
      MotionEvent.ACTION_MOVE -> {
        if (
          (activeLinkUrl != null || activeImageUrl != null) &&
            (abs(event.x - downX) > touchSlop || abs(event.y - downY) > touchSlop)
        ) {
          activeLinkUrl = null
          activeImageUrl = null
          removeCallbacks(linkLongPress)
        }
        return activeLinkUrl != null || activeImageUrl != null
      }
      MotionEvent.ACTION_UP -> {
        removeCallbacks(linkLongPress)
        val link = activeLinkUrl
        val img = activeImageUrl
        activeLinkUrl = null
        activeImageUrl = null
        if (img != null) {
          onImageClick?.invoke(img)
          return true
        }
        if (link != null) {
          onLinkClick?.invoke(link)
          return true
        }
        return false
      }
      MotionEvent.ACTION_CANCEL -> {
        removeCallbacks(linkLongPress)
        activeLinkUrl = null
        activeImageUrl = null
        return false
      }
    }
    return false
  }

  private fun findTargetAt(spanned: Spanned, x: Float, y: Float): Pair<String?, String?> {
    val layout = layout ?: return null to null
    val tx = (x - totalPaddingLeft + scrollX).toInt()
    val ty = (y - totalPaddingTop + scrollY).toInt()
    if (ty < 0 || ty > layout.height) return null to null
    val line = layout.getLineForVertical(ty)
    if (tx < layout.getLineLeft(line) || tx > layout.getLineRight(line)) return null to null
    val offset = layout.getOffsetForHorizontal(line, tx.toFloat())
    val img = spanned.getSpans(offset, offset, MarkdownImageSpan::class.java).firstOrNull()
      ?: if (offset > 0) spanned.getSpans(offset - 1, offset, MarkdownImageSpan::class.java).firstOrNull() else null
    if (img != null) return null to img.url
    val pill = spanned.getSpans(offset, offset, MarkdownPillLinkSpan::class.java).firstOrNull()
      ?: if (offset > 0) spanned.getSpans(offset - 1, offset, MarkdownPillLinkSpan::class.java).firstOrNull() else null
    if (pill != null) return pill.url to null
    val link = spanned.getSpans(offset, offset, MarkdownLinkSpan::class.java).firstOrNull()
    return link?.url to null
  }
}
