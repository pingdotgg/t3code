package com.margelo.nitro.app.t3markdown

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorFilter
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PorterDuff
import android.graphics.PorterDuffColorFilter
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
import android.text.style.CharacterStyle
import android.text.style.ClickableSpan
import android.text.style.ForegroundColorSpan
import android.text.style.LeadingMarginSpan
import android.text.style.LineBackgroundSpan
import android.text.style.LineHeightSpan
import android.text.style.MetricAffectingSpan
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
import java.text.BreakIterator
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.regex.Pattern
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
    private val linkVariantCache = LruCache<String, DocumentLinks>(64)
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

    private fun parseLinkVariant(obj: JSONObject): LinkVariant {
      val pill = obj.optJSONObject("pill")
      return LinkVariant(
        color = parseCssColor(obj.optString("color")),
        icon = obj.optString("icon"),
        iconTint = parseCssColor(obj.optString("iconTint"))?.let {
          PorterDuffColorFilter(it, PorterDuff.Mode.SRC_IN)
        },
        medium = obj.optString("fontFamily").isNotEmpty(),
        pill = pill?.let {
          LinkPill(it.optString("label"), it.optDouble("paddingHorizontal", 5.0).toFloat())
        },
      )
    }

    private fun parseLinkVariants(json: String): DocumentLinks {
      if (json.isBlank()) return DocumentLinks.NONE
      linkVariantCache.get(json)?.let { return it }
      val parsed = try {
        val arr = JSONArray(json)
        val map = HashMap<String, LinkVariant>(arr.length())
        var textPattern: Pattern? = null
        for (i in 0 until arr.length()) {
          val obj = arr.optJSONObject(i) ?: continue
          val pattern = obj.optString("textLinkPattern")
          if (pattern.isNotEmpty()) {
            if (textPattern == null) textPattern = compilePattern(pattern)
            continue
          }
          val url = obj.optString("url")
          // The first entry for a link wins, as the first matching variant does on iOS.
          if (url.isNotEmpty() && !map.containsKey(url)) map[url] = parseLinkVariant(obj)
        }
        DocumentLinks(map, textPattern)
      } catch (_: Throwable) {
        DocumentLinks.NONE
      }
      linkVariantCache.put(json, parsed)
      return parsed
    }

    private fun compilePattern(pattern: String): Pattern? =
      try {
        Pattern.compile(pattern)
      } catch (_: Throwable) {
        null
      }

    private val iconBitmaps = ConcurrentHashMap<String, Bitmap>()
    private val missingIcons = ConcurrentHashMap.newKeySet<String>()

    /** A link icon by its path in the app's assets, where the build puts the module's `vendor/icons`. */
    private fun loadIcon(path: String?): Bitmap? {
      if (path.isNullOrEmpty() || path.contains("..")) return null
      iconBitmaps[path]?.let { return it }
      if (missingIcons.contains(path)) return null
      val bitmap = try {
        AndroidHost.context.assets.open(path).use { BitmapFactory.decodeStream(it) }
      } catch (_: Throwable) {
        null
      }
      if (bitmap == null) missingIcons.add(path) else iconBitmaps[path] = bitmap
      return bitmap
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
        val inlineCodeBg = parseCssColor(obj.optString("codeBackgroundColor")) ?: codeBg
        val codeText = parseCssColor(obj.optString("codeBlockColor")) ?: bodyColor
        val codeBorder = parseCssColor(obj.optString("codeBlockBorderColor")) ?: 0x33808080
        val quoteColor = parseCssColor(obj.optString("blockquoteColor")) ?: bodyColor
        val quoteBorder = parseCssColor(obj.optString("blockquoteBorderColor")) ?: 0x66808080
        val hrColor = parseCssColor(obj.optString("thematicBreakColor")) ?: 0x33808080
        val bulletColor = parseCssColor(obj.optString("listStyleBulletColor")) ?: bodyColor
        val labels = obj.optJSONObject("labels")
        val linkVariants = ArrayList<Pair<Pattern, LinkVariant>>()
        val variantValues = obj.optJSONArray("linkVariants")
        if (variantValues != null) {
          for (index in 0 until variantValues.length()) {
            val entry = variantValues.optJSONObject(index) ?: continue
            val pattern = compilePattern(entry.optString("pattern")) ?: continue
            linkVariants.add(pattern to parseLinkVariant(entry))
          }
        }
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
          inlineCodeBg = inlineCodeBg,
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
          linkVariants = linkVariants,
          taskCheckedColor = parseCssColor(obj.optString("taskListCheckedColor")) ?: linkColor,
          taskBorderColor = parseCssColor(obj.optString("taskListBorderColor")) ?: bulletColor,
          taskCheckmarkColor = parseCssColor(obj.optString("taskListCheckmarkColor")) ?: Color.WHITE,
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
      links: DocumentLinks,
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
    private val OL_RE = Regex("^(\\s*)(\\d+)[.)]\\s+(.*)$")
    private val TASK_RE = Regex("^\\[([ xX])]\\s+(.*)$")
    private val TABLE_SEP_RE = Regex("^\\|?(\\s*:?-+:?\\s*\\|)+(\\s*:?-+:?\\s*)?\\|?$")
    private val ESCAPE_RE = Regex("\\\\([!-/:-@\\[-`{-~])")

    private val INLINE_RE = Regex(
      // 1: a backslash escape
      "\\\\([!-/:-@\\[-`{-~])" +
        // 2: inline code
        "|`([^`]+)`" +
        // 3: image alt, 4/5: its destination
        "|!\\[([^\\]]*)\\]\\((?:<([^>\\n]+)>|([^)\\s]+))(?:\\s+\"[^\"]*\")?\\)" +
        // 6: link label, 7/8: its destination
        "|\\[((?:\\\\.|[^\\]\\\\])+)\\]\\((?:<([^>\\n]+)>|([^)\\s]+))(?:\\s+\"[^\"]*\")?\\)" +
        // 9/10: strong
        "|\\*\\*([^*]+)\\*\\*" +
        "|(?<![A-Za-z0-9_])__([^_]+)__(?![A-Za-z0-9_])" +
        // 11: strikethrough
        "|~~([^~]+)~~" +
        // 12/13: emphasis; an underscore inside a word (snake_case) is text
        "|(?<!\\*)\\*([^*\\n]+)\\*(?!\\*)" +
        "|(?<![A-Za-z0-9_])_([^_\\n]+)_(?![A-Za-z0-9_])" +
        // 14: <scheme:autolink>, 15: <mail@autolink>
        "|<([A-Za-z][A-Za-z0-9+.-]{1,31}:[^\\s<>]*)>" +
        "|<([^\\s<>@]+@[^\\s<>@]+\\.[^\\s<>@]+)>" +
        // 16: bare URL
        "|(https?://[^\\s<>()]+)",
    )

    private val CODE_TOKEN_RE = Regex(
      "(//[^\\n]*|#[^\\n]*|/\\*[\\s\\S]*?\\*/)" +
        "|(\"([^\"\\\\]|\\\\.)*\"|'([^'\\\\]|\\\\.)*'|`([^`\\\\]|\\\\.)*`)" +
        "|\\b(const|let|var|function|return|if|else|for|while|switch|case|break|continue|import|export|from|default|type|interface|class|extends|implements|new|async|await|try|catch|finally|throw|typeof|instanceof|in|of|as|readonly|private|public|protected|override|fun|val|object|when|true|false|null|undefined|void|def|elif|pass|with|yield|lambda|fn|pub|struct|enum|impl|match|mut|ref|use|mod)\\b" +
        "|\\b(0x[0-9a-fA-F]+|\\d+(?:\\.\\d+)?)\\b" +
        "|\\b([A-Z][A-Za-z0-9_]+)\\b",
    )

    private const val EXCLUSIVE = Spanned.SPAN_EXCLUSIVE_EXCLUSIVE
    // The style's block margins (markdownStyle.ts), which iOS adds up between two blocks.
    private const val BLOCK_MARGIN_DP = 8f
    private const val FENCED_MARGIN_TOP_DP = 4f
    private const val FENCED_MARGIN_BOTTOM_DP = 12f
    // The blockquote's BorderWidth and GapWidth.
    private const val QUOTE_BAR_DP = 2f
    private const val QUOTE_INDENT_DP = 14f
    private const val CODE_PADDING_DP = 12f
    // An icon and the text it covers are one unbreakable unit, kept this narrow so a long token wraps.
    private const val ICON_RUN_EMS = 8f

    private class RenderContext(
      val style: MarkdownStyle,
      val links: DocumentLinks,
      val density: Float,
      val onImageLoaded: (() -> Unit)?,
    ) {
      val lineHeightPx = ceil(style.bodyLineHeight * density).toInt()

      fun dp(value: Float): Int = (value * density).roundToInt()

      /** The document's own variant for `url`, else the first of the style's that matches it. */
      fun variantFor(url: String): LinkVariant? {
        links.byUrl[url]?.let { return it }
        for ((pattern, variant) in style.linkVariants) {
          if (pattern.matcher(url).find()) return variant
        }
        return null
      }
    }

    private fun renderMarkdown(
      raw: String,
      style: MarkdownStyle,
      links: DocumentLinks,
      density: Float,
      onImageLoaded: (() -> Unit)?,
    ): SpannableStringBuilder {
      val sb = SpannableStringBuilder()
      val context = RenderContext(style, links, density, onImageLoaded)
      renderBlocks(sb, raw.replace("\r\n", "\n").split("\n"), context, 0)
      return sb
    }

    /**
     * A color under the spans already in the range. A span set later wins, so a link, inline code
     * or a syntax token inside a heading or a quote is set again after the color that surrounds it.
     */
    private fun setBaseColor(sb: SpannableStringBuilder, start: Int, end: Int, color: Int) {
      if (start >= end) return
      val inner = sb.getSpans(start, end, CharacterStyle::class.java)
      sb.setSpan(ForegroundColorSpan(color), start, end, EXCLUSIVE)
      for (span in inner) {
        if (span !is ForegroundColorSpan && span !is MarkdownLinkSpan) continue
        val spanStart = sb.getSpanStart(span)
        val spanEnd = sb.getSpanEnd(span)
        val flags = sb.getSpanFlags(span)
        sb.removeSpan(span)
        sb.setSpan(span, spanStart, spanEnd, flags)
      }
    }

    private fun startsBlock(trimmed: String): Boolean =
      trimmed.startsWith("```") ||
        trimmed.startsWith("~~~") ||
        trimmed.startsWith(">") ||
        HEADING_RE.matches(trimmed) ||
        HR_RE.matches(trimmed)

    /** `quoteDepth` is how many blockquotes hold these lines: what they draw is inset past the bars. */
    private fun renderBlocks(
      sb: SpannableStringBuilder,
      lines: List<String>,
      context: RenderContext,
      quoteDepth: Int,
    ) {
      val style = context.style
      val density = context.density
      val origin = sb.length
      val quoteInset = quoteDepth * context.dp(QUOTE_INDENT_DP)
      var marginBottom = 0f
      var i = 0

      // Two blocks are a blank line apart, as tall as the margins between them.
      fun appendBlockBreak(marginTop: Float = 0f, marginAfter: Float = BLOCK_MARGIN_DP) {
        val gap = marginBottom + marginTop
        marginBottom = marginAfter
        if (sb.length == origin) return
        if (sb[sb.length - 1] != '\n') sb.append('\n')
        sb.append('\n')
        sb.setSpan(BlockGapSpan(context.dp(gap)), sb.length - 1, sb.length, EXCLUSIVE)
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
          val fenceIndent = line.length - line.trimStart().length
          val langHint = trimmed.substring(fenceLength).trim().split(Regex("\\s+")).firstOrNull().orEmpty()
          val codeLines = ArrayList<String>()
          i++
          // CommonMark: a closing fence has no info string and is at least as long as the opener.
          fun isClosingFence(candidate: String) =
            candidate.length >= fenceLength && candidate.all { it == fenceChar }
          while (i < lines.size && !isClosingFence(lines[i].trim())) {
            // A fence inside a list item is indented with it; its code is not.
            val codeLine = lines[i]
            var drop = 0
            while (drop < fenceIndent && drop < codeLine.length && codeLine[drop] == ' ') drop++
            codeLines.add(codeLine.substring(drop))
            i++
          }
          if (i < lines.size) i++
          appendBlockBreak(FENCED_MARGIN_TOP_DP, FENCED_MARGIN_BOTTOM_DP)
          val codeStart = sb.length
          val codeBody = codeLines.joinToString("\n").ifEmpty { " " }
          sb.append(codeBody)
          val codeEnd = sb.length
          sb.setSpan(TypefaceSpan("monospace"), codeStart, codeEnd, EXCLUSIVE)
          sb.setSpan(
            AbsoluteSizeSpan((style.codeBlockFontSize * density).roundToInt(), false),
            codeStart,
            codeEnd,
            EXCLUSIVE,
          )
          sb.setSpan(ForegroundColorSpan(style.codeBlockColor), codeStart, codeEnd, EXCLUSIVE)
          sb.setSpan(
            LeadingMarginSpan.Standard(context.dp(CODE_PADDING_DP)),
            codeStart,
            codeEnd,
            EXCLUSIVE,
          )
          sb.setSpan(
            CodeBlockSpan(
              style.codeBlockBg,
              style.codeBlockBorder,
              context.dp(8f).toFloat(),
              context.dp(CODE_PADDING_DP),
              quoteInset,
            ),
            codeStart,
            codeEnd,
            EXCLUSIVE,
          )
          applySyntaxHighlight(sb, codeStart, codeBody, langHint, style)
          continue
        }

        // Thematic break
        if (HR_RE.matches(trimmed)) {
          appendBlockBreak(BLOCK_MARGIN_DP)
          val start = sb.length
          sb.append(" ")
          sb.setSpan(
            DividerSpan(style.hrColor, context.dp(1f).coerceAtLeast(1), quoteInset),
            start,
            sb.length,
            EXCLUSIVE,
          )
          i++
          continue
        }

        // Heading
        val heading = HEADING_RE.matchEntire(trimmed)
        if (heading != null) {
          appendBlockBreak(BLOCK_MARGIN_DP)
          val level = heading.groupValues[1].length.coerceIn(1, 6)
          val content = heading.groupValues[2]
          val start = sb.length
          appendInline(sb, content, context)
          val end = sb.length
          val sizePx = (style.headingSizes[level - 1] * density).roundToInt()
          sb.setSpan(AbsoluteSizeSpan(sizePx, false), start, end, EXCLUSIVE)
          sb.setSpan(StyleSpan(Typeface.BOLD), start, end, EXCLUSIVE)
          setBaseColor(sb, start, end, style.strongColor)
          i++
          continue
        }

        // Blockquote: its lines without their markers are blocks of their own, a nested quote among them.
        if (trimmed.startsWith(">")) {
          val quoted = ArrayList<String>()
          while (i < lines.size) {
            val candidate = lines[i].trimStart()
            if (!candidate.startsWith(">")) break
            quoted.add(candidate.substring(1).removePrefix(" "))
            i++
          }
          appendBlockBreak()
          val quoteStart = sb.length
          renderBlocks(sb, quoted, context, quoteDepth + 1)
          val quoteEnd = sb.length
          if (quoteEnd > quoteStart) {
            setBaseColor(sb, quoteStart, quoteEnd, style.blockquoteColor)
            sb.setSpan(
              LeadingMarginSpan.Standard(context.dp(QUOTE_INDENT_DP)),
              quoteStart,
              quoteEnd,
              EXCLUSIVE,
            )
            sb.setSpan(
              QuoteBarSpan(
                style.blockquoteBorder,
                context.dp(QUOTE_BAR_DP).coerceAtLeast(2),
                quoteInset,
              ),
              quoteStart,
              quoteEnd,
              EXCLUSIVE,
            )
          }
          continue
        }

        // Markdown table
        if (
          trimmed.contains("|") &&
            i + 1 < lines.size &&
            TABLE_SEP_RE.matches(lines[i + 1].trim())
        ) {
          appendBlockBreak(FENCED_MARGIN_TOP_DP, FENCED_MARGIN_BOTTOM_DP)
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
            appendInline(sb, cell, context)
            sb.setSpan(StyleSpan(Typeface.BOLD), cStart, sb.length, EXCLUSIVE)
            setBaseColor(sb, cStart, sb.length, style.strongColor)
          }
          for (row in rows) {
            sb.append('\n')
            row.forEachIndexed { idx, cell ->
              if (idx > 0) sb.append("  ·  ")
              appendInline(sb, cell, context)
            }
          }
          sb.setSpan(
            AbsoluteSizeSpan(((style.bodyFontSize - 1.5f) * density).roundToInt(), false),
            start,
            sb.length,
            EXCLUSIVE,
          )
          continue
        }

        // Unordered or ordered list block
        if (UL_RE.matches(line) || OL_RE.matches(line)) {
          appendBlockBreak()
          val listStart = sb.length
          var itemStart = -1
          var itemIndent = 0
          var itemMargin = 0
          fun closeItem() {
            if (itemStart < 0) return
            sb.setSpan(LeadingMarginSpan.Standard(itemIndent, itemMargin), itemStart, sb.length, EXCLUSIVE)
            itemStart = -1
          }
          while (i < lines.size) {
            val cur = lines[i]
            val u = UL_RE.matchEntire(cur)
            val o = if (u == null) OL_RE.matchEntire(cur) else null
            if (u == null && o == null) {
              // An indented line continues the item above it.
              val continuation = cur.trim()
              if (
                itemStart < 0 ||
                  continuation.isEmpty() ||
                  !cur.startsWith("  ") ||
                  startsBlock(continuation)
              ) {
                break
              }
              sb.append(' ')
              appendInline(sb, continuation, context)
              i++
              continue
            }
            closeItem()
            if (sb.length > listStart) sb.append('\n')
            itemStart = sb.length
            val indentDepth = ((u?.groupValues?.get(1) ?: o?.groupValues?.get(1) ?: "").length / 2).coerceAtMost(4)
            val bodyRaw = u?.groupValues?.get(2) ?: o?.groupValues?.get(3) ?: ""
            val task = if (u != null) TASK_RE.matchEntire(bodyRaw) else null
            val checked = task != null && task.groupValues[1].equals("x", true)
            val marker = when {
              task != null -> if (checked) "☑ " else "☐ "
              u != null -> "• "
              else -> "${o!!.groupValues[2]}. "
            }
            itemIndent = context.dp((indentDepth * 14).toFloat())
            itemMargin = itemIndent + context.dp(if (task != null) TASK_MARKER_DP else 16f)
            val body = task?.groupValues?.get(2) ?: bodyRaw
            sb.append(marker)
            sb.setSpan(
              if (task != null) {
                TaskCheckboxSpan(
                  checked,
                  style.taskCheckedColor,
                  style.taskBorderColor,
                  style.taskCheckmarkColor,
                  density,
                )
              } else {
                ForegroundColorSpan(style.bulletColor)
              },
              itemStart,
              itemStart + marker.length,
              EXCLUSIVE,
            )
            appendInline(sb, body.trimEnd(), context)
            i++
          }
          closeItem()
          sb.setSpan(SimpleLineHeightSpan(context.lineHeightPx), listStart, sb.length, EXCLUSIVE)
          continue
        }

        // Paragraph: its lines run on, unless one ends in a hard break (two spaces or a backslash).
        appendBlockBreak()
        val paraStart = sb.length
        var hardBreak = false
        while (i < lines.size) {
          val cur = lines[i]
          val curTrim = cur.trim()
          if (curTrim.isEmpty() || startsBlock(curTrim) || UL_RE.matches(cur) || OL_RE.matches(cur)) {
            break
          }
          if (sb.length > paraStart) sb.append(if (hardBreak) '\n' else ' ')
          val continues = i + 1 < lines.size && lines[i + 1].isNotBlank()
          val backslash = continues && curTrim.endsWith("\\") && !curTrim.endsWith("\\\\")
          hardBreak = backslash || cur.endsWith("  ")
          appendInline(sb, if (backslash) curTrim.dropLast(1) else curTrim, context)
          i++
        }
        if (sb.length > paraStart) {
          sb.setSpan(SimpleLineHeightSpan(context.lineHeightPx), paraStart, sb.length, EXCLUSIVE)
        }
      }
    }

    private fun splitTableRow(line: String): List<String> {
      val trimmed = line.trim().removePrefix("|").removeSuffix("|")
      return trimmed.split("|").map { it.trim() }
    }

    private fun hasRightToLeft(text: String): Boolean {
      for (char in text) {
        val direction = Character.getDirectionality(char)
        if (
          direction == Character.DIRECTIONALITY_RIGHT_TO_LEFT ||
            direction == Character.DIRECTIONALITY_RIGHT_TO_LEFT_ARABIC
        ) {
          return true
        }
      }
      return false
    }

    /**
     * How much of a link's text its icon span covers, from `start`: up to where a line may first
     * break, so the icon stays with its first word, but no more than fits ICON_RUN_EMS.
     */
    private fun iconRunEnd(label: String, start: Int, fontSizePx: Float): Int {
      val breaks = BreakIterator.getLineInstance()
      breaks.setText(label)
      var end = breaks.following(start).let { if (it == BreakIterator.DONE) label.length else it }
      while (end > start + 1 && label[end - 1].isWhitespace()) end--
      // Short words are the common case and need no measuring.
      if (end - start > 12) {
        val paint = TextPaint().apply { textSize = fontSizePx }
        val budget = fontSizePx * (ICON_RUN_EMS - ICON_SLOT_RATIO)
        end = start + paint.breakText(label, start, end, true, budget, null).coerceAtLeast(1)
      }
      if (end < label.length && Character.isLowSurrogate(label[end]) && Character.isHighSurrogate(label[end - 1])) {
        end = if (end - 1 > start) end - 1 else end + 1
      }
      return end
    }

    /** A link as its variant draws it: a pill, its text behind an icon, or plain link text. */
    private fun appendLink(
      sb: SpannableStringBuilder,
      label: String,
      url: String,
      context: RenderContext,
      variant: LinkVariant? = context.variantFor(url),
    ) {
      val style = context.style
      val start = sb.length
      val color = variant?.color ?: style.linkColor
      val icon = loadIcon(variant?.icon)
      val pill = variant?.pill
      if (variant != null && pill != null) {
        val shown = pill.label.ifEmpty { label }
        sb.append(shown)
        sb.setSpan(
          MarkdownPillLinkSpan(
            url,
            shown,
            color,
            icon,
            variant.iconTint,
            pill.padHDp * context.density,
            variant.medium,
          ),
          start,
          sb.length,
          EXCLUSIVE,
        )
        return
      }
      sb.append(label)
      val iconStart = label.indexOfFirst { !it.isWhitespace() }
      // A replacement reads as a neutral character, so right-to-left text keeps its words in order without one.
      if (icon != null && iconStart >= 0 && !hasRightToLeft(label)) {
        sb.setSpan(
          MarkdownLinkIconSpan(icon, variant?.iconTint, color, style.linkUnderline),
          start + iconStart,
          start + iconRunEnd(label, iconStart, style.bodyFontSize * context.density),
          EXCLUSIVE,
        )
      }
      if (variant?.medium == true) sb.setSpan(MediumWeightSpan(), start, sb.length, EXCLUSIVE)
      sb.setSpan(MarkdownLinkSpan(url, color, style.linkUnderline), start, sb.length, EXCLUSIVE)
    }

    /** Plain text, where the document's `textLinkPattern` (a `$skill` or a model mention) makes links. */
    private fun appendText(
      sb: SpannableStringBuilder,
      input: String,
      from: Int,
      to: Int,
      context: RenderContext,
    ) {
      val pattern = context.links.textPattern
      if (pattern == null) {
        sb.append(input, from, to)
        return
      }
      // The pattern looks around a mention, so it reads the whole line and matches in this run.
      val matcher = pattern.matcher(input)
      matcher.region(from, to)
      matcher.useTransparentBounds(true)
      matcher.useAnchoringBounds(false)
      var cursor = from
      while (matcher.find()) {
        if (matcher.end() == matcher.start()) continue
        sb.append(input, cursor, matcher.start())
        val mention = matcher.group()
        appendLink(sb, mention, mention, context)
        cursor = matcher.end()
      }
      sb.append(input, cursor, to)
    }

    private fun appendInline(sb: SpannableStringBuilder, input: String, context: RenderContext) {
      val style = context.style
      val density = context.density
      var cursor = 0
      for (match in INLINE_RE.findAll(input)) {
        if (match.range.first > cursor) appendText(sb, input, cursor, match.range.first, context)
        val escaped = match.groups[1]?.value
        val codeText = match.groups[2]?.value
        val imgAlt = match.groups[3]?.value
        val imgUrl = match.groups[4]?.value ?: match.groups[5]?.value
        val linkLabel = match.groups[6]?.value
        val linkUrl = match.groups[7]?.value ?: match.groups[8]?.value
        val bold = match.groups[9]?.value ?: match.groups[10]?.value
        val strike = match.groups[11]?.value
        val italic = match.groups[12]?.value ?: match.groups[13]?.value
        val autolink = match.groups[14]?.value
        val mailAutolink = match.groups[15]?.value
        val bareUrl = match.groups[16]?.value

        val start = sb.length
        when {
          escaped != null -> sb.append(escaped)
          codeText != null -> {
            val variant = context.links.byUrl[codeText]
            if (variant?.pill != null) {
              appendLink(sb, codeText, codeText, context, variant)
            } else {
              // A background needs room around the code; without one the code sits in the text.
              val padded = Color.alpha(style.inlineCodeBg) != 0
              if (padded) sb.append(' ')
              sb.append(codeText)
              if (padded) sb.append(' ')
              val end = sb.length
              sb.setSpan(TypefaceSpan("monospace"), start, end, EXCLUSIVE)
              sb.setSpan(
                AbsoluteSizeSpan((style.inlineCodeFontSize * density).roundToInt(), false),
                start,
                end,
                EXCLUSIVE,
              )
              sb.setSpan(ForegroundColorSpan(style.inlineCodeColor), start, end, EXCLUSIVE)
              if (padded) sb.setSpan(BackgroundColorSpan(style.inlineCodeBg), start, end, EXCLUSIVE)
            }
          }
          imgUrl != null -> {
            val bitmap = requestImage(imgUrl, context.onImageLoaded)
            val placeholder = imgAlt?.takeIf { it.isNotEmpty() } ?: "image"
            sb.append("￼")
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
              EXCLUSIVE,
            )
          }
          linkLabel != null && linkUrl != null -> {
            val label = if (linkLabel.contains('\\')) linkLabel.replace(ESCAPE_RE, "\$1") else linkLabel
            appendLink(sb, label, linkUrl, context)
          }
          bold != null -> {
            appendInline(sb, bold, context)
            val end = sb.length
            sb.setSpan(StyleSpan(Typeface.BOLD), start, end, EXCLUSIVE)
            setBaseColor(sb, start, end, style.strongColor)
          }
          strike != null -> {
            sb.append(strike)
            val end = sb.length
            sb.setSpan(StrikethroughSpan(), start, end, EXCLUSIVE)
            sb.setSpan(ForegroundColorSpan(style.strikethroughColor), start, end, EXCLUSIVE)
          }
          italic != null -> {
            appendInline(sb, italic, context)
            sb.setSpan(StyleSpan(Typeface.ITALIC), start, sb.length, EXCLUSIVE)
          }
          autolink != null -> appendLink(sb, autolink, autolink, context)
          mailAutolink != null -> appendLink(sb, mailAutolink, "mailto:$mailAutolink", context)
          bareUrl != null -> {
            val cleaned = bareUrl.trimEnd('.', ',', ';', ':', ')', ']')
            appendLink(sb, cleaned, cleaned, context)
            if (cleaned.length < bareUrl.length) sb.append(bareUrl, cleaned.length, bareUrl.length)
          }
        }
        cursor = match.range.last + 1
      }
      if (cursor < input.length) appendText(sb, input, cursor, input.length, context)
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

private class LinkPill(val label: String, val padHDp: Float)

private data class LinkMenuItem(val id: String, val label: String, val disabled: Boolean)

/** How a link is drawn: with a `pill` as one unbreakable box, else as its own text behind the icon. */
private class LinkVariant(
  val color: Int?,
  val icon: String,
  val iconTint: ColorFilter?,
  val medium: Boolean,
  val pill: LinkPill?,
)

/** One document's `linksJson`: its links' variants by URL, and the plain text it links (mentions). */
private class DocumentLinks(val byUrl: Map<String, LinkVariant>, val textPattern: Pattern?) {
  companion object {
    val NONE = DocumentLinks(emptyMap(), null)
  }
}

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
  val inlineCodeBg: Int = 0xFFF4F4F5.toInt(),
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
  val linkVariants: List<Pair<Pattern, LinkVariant>> = emptyList(),
  val taskCheckedColor: Int = 0xFF2563EB.toInt(),
  val taskBorderColor: Int = 0xFF52525B.toInt(),
  val taskCheckmarkColor: Int = Color.WHITE,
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

// The icon is a square of the text's size, followed by a quarter of it as a gap.
private const val ICON_SLOT_RATIO = 1.25f
// A task item's 14 dp checkbox and the gap after it.
private const val TASK_BOX_DP = 14f
private const val TASK_MARKER_DP = 22f

private val MEDIUM_TYPEFACE: Typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)

/** `base` at medium weight, the weight a chip's label has; bold text keeps its own. */
private fun mediumTypeface(base: Typeface?): Typeface {
  if (base == null || base == Typeface.DEFAULT) return MEDIUM_TYPEFACE
  if (base.isBold) return base
  return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
    Typeface.create(base, 500, base.isItalic)
  } else {
    Typeface.create(MEDIUM_TYPEFACE, base.style)
  }
}

// Drawing happens on the main thread only, so every icon shares these.
private val iconPaint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
private val iconRect = RectF()
private val iconMetrics = Paint.FontMetrics()

/** `icon` as a square of the text's size at `x`, centred on the line of `text`. */
private fun drawLinkIcon(
  canvas: Canvas,
  icon: Bitmap,
  tint: ColorFilter?,
  x: Float,
  baseline: Float,
  text: Paint,
) {
  val size = text.textSize
  text.getFontMetrics(iconMetrics)
  val top = baseline + (iconMetrics.ascent + iconMetrics.descent - size) / 2f
  iconRect.set(x, top, x + size, top + size)
  iconPaint.colorFilter = tint
  canvas.drawBitmap(icon, null, iconRect, iconPaint)
}

private class MediumWeightSpan : MetricAffectingSpan() {
  override fun updateDrawState(paint: TextPaint) {
    paint.typeface = mediumTypeface(paint.typeface)
  }

  override fun updateMeasureState(paint: TextPaint) {
    paint.typeface = mediumTypeface(paint.typeface)
  }
}

/** A link as one unbreakable box: its icon, then `label` in place of the link's text. */
private class MarkdownPillLinkSpan(
  val url: String,
  private val label: String,
  private val color: Int,
  private val icon: Bitmap?,
  private val iconTint: ColorFilter?,
  private val padHPx: Float,
  private val medium: Boolean,
) : ReplacementSpan() {
  private val textPaint = TextPaint(Paint.ANTI_ALIAS_FLAG)

  // The run's paint carries the size and weight of the text around the pill (a heading, bold).
  private fun labelPaint(source: Paint): TextPaint {
    textPaint.set(source)
    if (medium) textPaint.typeface = mediumTypeface(source.typeface)
    textPaint.color = color
    textPaint.isUnderlineText = false
    return textPaint
  }

  override fun getSize(
    paint: Paint,
    text: CharSequence?,
    start: Int,
    end: Int,
    fm: Paint.FontMetricsInt?,
  ): Int {
    val labelPaint = labelPaint(paint)
    val slot = if (icon != null) labelPaint.textSize * ICON_SLOT_RATIO else 0f
    return ceil(labelPaint.measureText(label) + slot + padHPx * 2f).toInt()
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
    val labelPaint = labelPaint(paint)
    var left = x + padHPx
    if (icon != null) {
      drawLinkIcon(canvas, icon, iconTint, left, y.toFloat(), labelPaint)
      left += labelPaint.textSize * ICON_SLOT_RATIO
    }
    canvas.drawText(label, left, y.toFloat(), labelPaint)
  }
}

/**
 * A link's icon in front of its first word, which the span covers and draws itself. A line can
 * break on either side of a replacement, so an icon of its own could end a line without its link.
 */
private class MarkdownLinkIconSpan(
  private val icon: Bitmap,
  private val iconTint: ColorFilter?,
  private val color: Int,
  private val underline: Boolean,
) : ReplacementSpan() {
  override fun getSize(
    paint: Paint,
    text: CharSequence?,
    start: Int,
    end: Int,
    fm: Paint.FontMetricsInt?,
  ): Int {
    if (text == null) return 0
    return ceil(paint.textSize * ICON_SLOT_RATIO + paint.measureText(text, start, end)).toInt()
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
    if (text == null) return
    // A replacement's paint has the run's size and weight but not the link's color.
    val oldColor = paint.color
    val oldUnderline = paint.isUnderlineText
    paint.color = color
    paint.isUnderlineText = underline
    drawLinkIcon(canvas, icon, iconTint, x, y.toFloat(), paint)
    canvas.drawText(text, start, end, x + paint.textSize * ICON_SLOT_RATIO, y.toFloat(), paint)
    paint.color = oldColor
    paint.isUnderlineText = oldUnderline
  }
}

/** A task item's checkbox, drawn over its marker. */
private class TaskCheckboxSpan(
  private val checked: Boolean,
  private val checkedColor: Int,
  private val borderColor: Int,
  private val checkmarkColor: Int,
  private val density: Float,
) : ReplacementSpan() {
  private val boxPaint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val box = RectF()
  private val checkmark = Path()

  override fun getSize(
    paint: Paint,
    text: CharSequence?,
    start: Int,
    end: Int,
    fm: Paint.FontMetricsInt?,
  ): Int = ceil(TASK_MARKER_DP * density).toInt()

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
    val size = TASK_BOX_DP * density
    val radius = 3f * density
    val stroke = 1.5f * density
    val boxTop = y + (paint.ascent() + paint.descent() - size) / 2f
    if (!checked) {
      boxPaint.style = Paint.Style.STROKE
      boxPaint.strokeWidth = stroke
      boxPaint.color = borderColor
      box.set(x + stroke / 2f, boxTop + stroke / 2f, x + size - stroke / 2f, boxTop + size - stroke / 2f)
      canvas.drawRoundRect(box, radius, radius, boxPaint)
      return
    }
    boxPaint.style = Paint.Style.FILL
    boxPaint.color = checkedColor
    box.set(x, boxTop, x + size, boxTop + size)
    canvas.drawRoundRect(box, radius, radius, boxPaint)
    checkmark.rewind()
    checkmark.moveTo(x + size * 0.25f, boxTop + size * 0.52f)
    checkmark.lineTo(x + size * 0.43f, boxTop + size * 0.70f)
    checkmark.lineTo(x + size * 0.76f, boxTop + size * 0.32f)
    boxPaint.style = Paint.Style.STROKE
    boxPaint.strokeWidth = stroke
    boxPaint.strokeCap = Paint.Cap.ROUND
    boxPaint.strokeJoin = Paint.Join.ROUND
    boxPaint.color = checkmarkColor
    canvas.drawPath(checkmark, boxPaint)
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

/**
 * A fenced code block's box: a rounded, bordered background behind its lines, with padding above
 * the first and below the last. `inset` is where the box starts, past an enclosing quote's bars.
 */
private class CodeBlockSpan(
  private val bgColor: Int,
  private val borderColor: Int,
  private val radius: Float,
  private val padding: Int,
  private val inset: Int,
) : LineBackgroundSpan, LineHeightSpan {
  private val rect = RectF()

  override fun chooseHeight(
    text: CharSequence,
    start: Int,
    end: Int,
    spanstartv: Int,
    lineHeight: Int,
    fm: Paint.FontMetricsInt,
  ) {
    val spanned = text as? Spanned ?: return
    if (start <= spanned.getSpanStart(this)) {
      fm.ascent -= padding
      fm.top -= padding
    }
    if (end >= spanned.getSpanEnd(this)) {
      fm.descent += padding
      fm.bottom += padding
    }
  }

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
    val spanned = text as? Spanned
    val first = spanned == null || start <= spanned.getSpanStart(this)
    val last = spanned == null || end >= spanned.getSpanEnd(this)
    val oldColor = paint.color
    val oldStyle = paint.style
    val oldStrokeWidth = paint.strokeWidth
    val boxLeft = (left + inset).toFloat()
    // Each line draws its slice of one rounded box that runs past the line where the block goes on.
    val save = canvas.save()
    canvas.clipRect(boxLeft, top.toFloat(), right.toFloat(), bottom.toFloat())
    rect.set(
      boxLeft + 0.5f,
      if (first) top + 0.5f else top - radius * 2f,
      right - 0.5f,
      if (last) bottom - 0.5f else bottom + radius * 2f,
    )
    paint.style = Paint.Style.FILL
    paint.color = bgColor
    canvas.drawRoundRect(rect, radius, radius, paint)
    paint.style = Paint.Style.STROKE
    paint.strokeWidth = 1f
    paint.color = borderColor
    canvas.drawRoundRect(rect, radius, radius, paint)
    canvas.restoreToCount(save)
    paint.color = oldColor
    paint.style = oldStyle
    paint.strokeWidth = oldStrokeWidth
  }
}

private class QuoteBarSpan(
  private val color: Int,
  private val barWidth: Int,
  private val inset: Int,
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
    val barLeft = (left + inset).toFloat()
    canvas.drawRect(barLeft, top.toFloat(), barLeft + barWidth, bottom.toFloat(), paint)
    paint.color = oldColor
    paint.style = oldStyle
  }
}

private class DividerSpan(
  private val color: Int,
  private val heightPx: Int,
  private val inset: Int,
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
    canvas.drawRect((left + inset).toFloat(), cy, right.toFloat(), cy + heightPx, paint)
    paint.color = oldColor
  }
}

/** The blank line between two blocks, as tall as the margins between them. */
private class BlockGapSpan(private val heightPx: Int) : LineHeightSpan {
  override fun chooseHeight(
    text: CharSequence,
    start: Int,
    end: Int,
    spanstartv: Int,
    lineHeight: Int,
    fm: Paint.FontMetricsInt,
  ) {
    fm.ascent = -heightPx
    fm.top = -heightPx
    fm.descent = 0
    fm.bottom = 0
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
