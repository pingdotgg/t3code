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
import android.graphics.RectF
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.text.Layout
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.SpannedString
import android.text.TextPaint
import android.text.style.AbsoluteSizeSpan
import android.text.style.BackgroundColorSpan
import android.text.style.CharacterStyle
import android.text.style.ClickableSpan
import android.text.style.ForegroundColorSpan
import android.text.style.LeadingMarginSpan
import android.text.style.LineBackgroundSpan
import android.text.style.LineHeightSpan
import android.text.style.ReplacementSpan
import android.text.style.StrikethroughSpan
import android.text.style.StyleSpan
import android.text.style.TypefaceSpan
import android.util.Log
import android.util.LruCache
import android.util.TypedValue
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.widget.TextView
import com.margelo.nitro.app.t3highlights.T3HighlightsNative
import com.margelo.nitro.app.t3uikit.decodeDataImage
import com.margelo.nitro.app.t3uikit.SvgRasterizer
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
  private val container: MarkdownContainerView,
  override val nativeState: ViewState,
) : HybridT3MarkdownViewSpec(), NativeView, ViewOperations by nativeState {
  private var dirty = false
  private var showsPlaceholder = false
  private var taskSourceLines: List<Int> = emptyList()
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

  // A document that stops streaming is drawn whole again: what was held back, and nothing kept.
  override var streaming: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      dirty = true
    }

  override var linksJson: String = ""
    set(value) {
      if (field == value) return
      field = value
      dirty = true
    }

  override var linkMenusJson: String = ""

  // The document already measures to its content when offered more width than it needs.
  override var hugsContent: Boolean = false

  // This renderer never typesets math, so the source already shows.
  override var literalMath: Boolean = false

  override var preserveSoftBreaks: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      dirty = true
    }

  override var blockSlotsJson: String = ""

  override fun setOnLayoutInvalidated(listener: Callback<() -> Unit>?) {
    onLayoutInvalidatedListener = listener
  }

  override fun setOnLinkPress(listener: Callback<(url: String) -> Unit>?) {
    onLinkPressListener = listener
  }

  override fun setOnLinkMenuAction(listener: Callback<(url: String, id: String) -> Unit>?) {
    onLinkMenuActionListener = listener
  }

  override fun setOnImagePress(listener: Callback<(url: String) -> Unit>?) {
    onImagePressListener = listener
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
    val document = renderCached(markdown, styleJson, linksJson, style, links, density, false, null)
    // A code block's and a table's layout do not depend on the width, so they are built here too.
    for (segment in document.segments) {
      if (segment is CodeSegment) segment.layout else if (segment is TableSegment) segment.grid
    }
  }

  override fun afterUpdate() {
    nativeState.afterUpdate()
    if (!dirty) return
    dirty = false
    applyRenderedMarkdown(streaming)
  }

  private fun handleLinkPress(url: String) {
    val listener = onLinkPressListener
    if (listener != null) {
      listener.callAndForget(url)
      return
    }
    try {
      val intent = Intent(Intent.ACTION_VIEW, Uri.parse(linkDestination(url))).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      AndroidHost.context.startActivity(intent)
    } catch (_: Throwable) {}
  }

  private fun linkDestination(url: String): String = parseLinkVariants(linksJson).byUrl[url]?.destination ?: url

  /** A long-pressed link's own menu from `linkMenusJson`, else Open and Copy. */
  private fun showLinkMenu(url: String, anchor: View, x: Float, y: Float) {
    val table = anchor as? TableGridView
    val expectedGrid = table?.grid
    val destination = linkDestination(url)
    val own = parseLinkMenus(linkMenusJson)[destination]
    val style = parseStyle(styleJson)
    anchor.setOnCreateContextMenuListener { menu, _, _ ->
      if (own != null) {
        for (item in own) {
          menu.add(item.label).apply {
            isEnabled = !item.disabled
            setOnMenuItemClickListener {
              if (table != null && table.grid !== expectedGrid) return@setOnMenuItemClickListener false
              onLinkMenuActionListener?.callAndForget(url, item.id)
              true
            }
          }
        }
      } else {
        menu.add(style.openLinkLabel).setOnMenuItemClickListener {
          if (table != null && table.grid !== expectedGrid) return@setOnMenuItemClickListener false
          handleLinkPress(url)
          true
        }
        menu.add(style.copyLinkLabel).setOnMenuItemClickListener {
          if (table != null && table.grid !== expectedGrid) return@setOnMenuItemClickListener false
          val clipboard =
            anchor.context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
          clipboard?.setPrimaryClip(ClipData.newPlainText(destination, destination))
          true
        }
      }
    }
    anchor.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
    anchor.showContextMenu(x, y)
  }

  /** What is drawn of `markdown`: while it streams, not a table row that is still arriving. */
  private fun shownMarkdown(): String = if (streaming) withoutUnfinishedTableRow(markdown) else markdown

  private fun applyRenderedMarkdown(keepUnchanged: Boolean) {
    val density = container.resources.displayMetrics.density
    val style = parseStyle(styleJson)
    val links = parseLinkVariants(linksJson)
    val selfRef = WeakReference(this)
    val timed = Log.isLoggable(LOG_TAG, Log.DEBUG)
    val started = if (timed) System.nanoTime() else 0L
    val rendered = renderCached(shownMarkdown(), styleJson, linksJson, style, links, density, preserveSoftBreaks) {
      mainHandler.post {
        val host = selfRef.get() ?: return@post
        host.onImageBitmapLoaded()
      }
    }
    val built = if (timed) System.nanoTime() else 0L
    showsPlaceholder = rendered.missingImages
    taskSourceLines = rendered.taskSourceLines
    container.setDocument(rendered, style, keepUnchanged)
    nativeState.layoutNode.markDirty()
    if (timed) {
      // `adb shell setprop log.tag.T3Markdown DEBUG` turns this on; measuring is logged apart.
      val now = System.nanoTime()
      Log.d(LOG_TAG, "bind chars=${markdown.length} render=${(built - started) / 1000}us set=${(now - built) / 1000}us")
    }
  }

  // Every view waiting for the image is told. Only one that still shows a placeholder draws again:
  // a render with placeholders is never reused by a view that can wait (see renderCached), so no
  // cache entry has to be evicted, whichever render asked for the image.
  private fun onImageBitmapLoaded() {
    if (!showsPlaceholder) return
    applyRenderedMarkdown(false)
    onLayoutInvalidatedListener?.callAndForget()
  }

  /** Flips a task item here, as iOS does, and tells the listener; the next `markdown` prop replaces it. */
  private fun toggleTask(index: Int, checked: Boolean, text: String) {
    if (streaming || dirty) return
    val sourceLine = taskSourceLines.getOrNull(index) ?: return
    val toggled = toggleTaskItem(markdown, sourceLine, checked, text) ?: return
    markdown = toggled.markdown
    dirty = false
    applyRenderedMarkdown(false)
    onLayoutInvalidatedListener?.callAndForget()
    onTaskListItemPressListener?.callAndForget(index.toDouble(), toggled.checked, toggled.text)
  }

  init {
    nativeState.bind(this)
    container.callbacks.onLinkClick = { url -> handleLinkPress(url) }
    container.callbacks.onLinkLongClick = { url, anchor, x, y -> showLinkMenu(url, anchor, x, y) }
    container.callbacks.onImageClick = { url -> onImagePressListener?.callAndForget(url) }
    // iOS flips a checkbox on a tap whether or not a screen listens, so Android does too.
    container.callbacks.onTaskClick = { index, checked, text -> toggleTask(index, checked, text) }
  }

  companion object : HybridT3MarkdownViewSpec.Companion {
    private val mainHandler = Handler(Looper.getMainLooper())
    private const val LOG_TAG = "T3Markdown"
    private val EMPTY_DOCUMENT = RenderedDocument(emptyList(), false)
    private val styleCache = HashMap<String, MarkdownStyle>(16)
    private val linkVariantCache = LruCache<String, DocumentLinks>(64)
    private val renderedCache = LruCache<RenderKey, RenderedDocument>(128)
    private val imageBitmapCache = object : LruCache<String, Bitmap>(16 * 1024 * 1024) {
      override fun sizeOf(key: String, value: Bitmap): Int = value.byteCount
    }
    private val pendingImageWaiters = ConcurrentHashMap<String, MutableList<() -> Unit>>()
    private val imageHttpClient = OkHttpClient()
    private val imageExecutor = Executors.newFixedThreadPool(3) { r ->
      Thread(r, "t3-md-image").apply { isDaemon = true }
    }

    override fun constructor(): HybridT3MarkdownView {
      val container = MarkdownContainerView(AndroidHost.context)
      val measure = LayoutNode.Measure { width, widthMode, _, _ ->
        if (!Log.isLoggable(LOG_TAG, Log.DEBUG)) {
          container.measureForLayout(width, widthMode)
        } else {
          val started = System.nanoTime()
          val packed = container.measureForLayout(width, widthMode)
          val micros = (System.nanoTime() - started) / 1000
          if (micros > 50) Log.d(LOG_TAG, "measure segments=${container.childCount} width=$width took=${micros}us")
          packed
        }
      }
      return HybridT3MarkdownView(container, ViewState(container, measure))
    }

    // The same text renders differently with its soft breaks kept, so that is part of the key.
    private data class RenderKey(
      val styleJson: String,
      val linksJson: String,
      val densityBits: Int,
      val softBreaks: Boolean,
      val markdown: String,
    )

    private fun cacheKey(
      styleJson: String,
      linksJson: String,
      density: Float,
      softBreaks: Boolean,
      markdown: String,
    ): RenderKey = RenderKey(styleJson, linksJson, density.toRawBits(), softBreaks, markdown)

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
        destination = obj.optString("destination").takeIf { it.isNotEmpty() },
        preserveLabel = obj.optBoolean("preserveLabel", false),
        color = parseCssColor(obj.optString("color")),
        icon = obj.optString("icon"),
        iconTint = parseCssColor(obj.optString("iconTint"))?.let {
          PorterDuffColorFilter(it, PorterDuff.Mode.SRC_IN)
        },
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
          codeBlockLineHeight = obj.optDouble("codeBlockLineHeight", 0.0).toFloat(),
          codeBlockPadding = obj.optDouble("codeBlockPadding", 12.0).toFloat(),
          blockBorderWidth = obj.optDouble("codeBlockBorderWidth", 1.0 / 3.0).toFloat(),
          tableHeaderBg = parseCssColor(obj.optString("tableHeaderBackgroundColor")) ?: codeBg,
          tableCellPaddingH = obj.optDouble("tableCellPaddingHorizontal", 10.0).toFloat(),
          tableCellPaddingV = obj.optDouble("tableCellPaddingVertical", 7.0).toFloat(),
          imageMaxHeight = obj.optDouble("imageMaxHeight", 480.0).toFloat(),
          inlineImageSize = obj.optDouble("inlineImageSize", 20.0).toFloat(),
          copyLabel = labels?.optString("copy").orEmpty().ifEmpty { "Copy" },
          copiedLabel = labels?.optString("copied").orEmpty().ifEmpty { "Copied" },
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
      softBreaks: Boolean,
      onImageLoaded: (() -> Unit)?,
    ): RenderedDocument {
      if (markdown.isEmpty()) return EMPTY_DOCUMENT
      val key = cacheKey(styleJson, linksJson, density, softBreaks, markdown)
      // A render with placeholders is not reused by a view that can wait for the images: it renders
      // again, which asks for them (another view of the same text may be the one waiting so far).
      renderedCache.get(key)?.let { if (!it.missingImages || onImageLoaded == null) return it }
      val built = renderMarkdown(markdown, style, links, density, softBreaks, onImageLoaded)
      renderedCache.put(key, built)
      return built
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
        var responseIsSvg = false
        val bytes = when {
          url.startsWith("data:image/", ignoreCase = true) -> {
            decodeDataImage(url)
          }
          url.startsWith("file://") -> {
            val path = Uri.parse(url).path
            if (path != null) File(path).takeIf { it.isFile }?.readBytes() else null
          }
          url.startsWith("http://", ignoreCase = true) || url.startsWith("https://", ignoreCase = true) -> {
            val req = Request.Builder().url(url).get().build()
            imageHttpClient.newCall(req).execute().use { resp ->
              responseIsSvg = resp.body?.contentType()?.let {
                it.type.equals("image", ignoreCase = true) && it.subtype.equals("svg+xml", ignoreCase = true)
              } == true
              if (resp.isSuccessful) resp.body?.bytes() else null
            }
          }
          else -> null
        } ?: return null

        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
          val isSvg = responseIsSvg || url.startsWith("data:image/svg+xml", ignoreCase = true) ||
            url.contains(".svg", ignoreCase = true) ||
            String(bytes, 0, minOf(bytes.size, 256), Charsets.UTF_8).contains("<svg")
          if (!isSvg) return null
          val png = SvgRasterizer.rasterizeToPng(bytes, 1024)
          return BitmapFactory.decodeByteArray(png, 0, png.size)
        }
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
    private val UL_RE = Regex("^([ \t]*)[-*+][ \t]+(.*)$")
    private val OL_RE = Regex("^([ \t]*)([0-9]{1,9})[.)][ \t]+(.*)$")
    private val TASK_RE = Regex("^\\[([ xX])]\\s+(.*)$")
    private val TABLE_CELL_SEP_RE = Regex(":?-+:?")
    private val TABLE_MARKER_RE = Regex("([ \t]*)(?:([-*+])|([0-9]{1,9})[.)])([ \t]+)")
    private data class TableMarker(val column: Int, val content: Int, val number: String?)
    private data class TableHeader(val text: String, val markers: List<TableMarker>, val checked: Boolean?, val checkbox: Int?) {
      val content: Int get() = markers.lastOrNull()?.content ?: 0
    }
    private fun tableHeader(line: String, allowWidePadding: Boolean = false): TableHeader? {
      var offset = 0
      var column = 0
      val markers = ArrayList<TableMarker>()
      while (true) {
        val marker = TABLE_MARKER_RE.matchAt(line, offset) ?: break
        val padding = marker.groups[4]!!
        for (at in marker.groups[1]!!.range) column += if (line[at] == '\t') 4 - column % 4 else 1
        val markerColumn = column
        for (at in marker.groups[1]!!.range.last + 1 until padding.range.first) column++
        val beforePadding = column
        for (at in padding.range) column += if (line[at] == '\t') 4 - column % 4 else 1
        if (!allowWidePadding && column - beforePadding > 4) return null
        offset = marker.range.last + 1
        markers.add(TableMarker(markerColumn, column, marker.groups[3]?.value))
      }
      val body = line.substring(offset)
      val task = if (markers.lastOrNull()?.number == null && markers.isNotEmpty()) TASK_RE.matchEntire(body) else null
      return TableHeader(task?.groupValues?.get(2) ?: body.trim(), markers, task?.groupValues?.get(1)?.equals("x", true), if (task != null) offset + 1 else null)
    }

    private fun startsTable(lines: List<String>, index: Int, minIndent: Int = 0): Boolean {
      val line = lines[index]
      val next = lines.getOrNull(index + 1) ?: return false
      val header = tableHeader(line) ?: return false
      return indentation(next) - maxOf(minIndent, header.content) in 0..3 &&
        isTableSyntax(header.text, next.trim())
    }

    private fun isTableSyntax(header: String, delimiter: String): Boolean {
      if (startsBlock(header.trim()) || htmlBlockEnd(listOf(header), 0) != 0) return false
      val separators = splitTableRow(delimiter)
      return header.indices.any { isTablePipe(header, it) } && separators.isNotEmpty() &&
        separators.all { TABLE_CELL_SEP_RE.matches(it) } && splitTableRow(header).size == separators.size
    }

    private fun isTablePipe(line: String, index: Int): Boolean {
      if (line.getOrNull(index) != '|') return false
      var backslashes = 0
      var before = index - 1
      while (before >= 0 && line[before] == '\\') { backslashes++; before-- }
      return backslashes % 2 == 0
    }

    private fun isTableBodyRow(lines: List<String>, index: Int, contentIndent: Int): Boolean {
      val line = lines[index]
      return line.isNotBlank() && !UL_RE.matches(line) && !OL_RE.matches(line) && !startsBlock(line.trim()) &&
        (!line.trimStart().startsWith("<") || htmlBlockEnd(lines, index, contentIndent) == index) &&
        indentation(line) >= contentIndent
    }

    private val ESCAPE_RE = Regex("\\\\([!-/:-@\\[-`{-~])")
    private val SETEXT_RE = Regex("^ {0,3}(=+|-+)[ \\t]*$")
    // `[label]: destination`, with an optional title that is not shown.
    private val LINK_REF_DEF_RE = Regex("^ {0,3}\\[((?:\\\\.|[^\\]\\\\])+)]:[ \\t]*(?:<([^>\\n]*)>|(\\S+))(?:[ \\t]+(?:\"[^\"]*\"|'[^']*'|\\([^)]*\\)))?[ \\t]*$")
    // The tags that start an HTML block wherever they stand at the start of a line (CommonMark's kind 6).
    private val HTML_BLOCK_RE = Regex(
      "^ {0,3}</?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \\t]|/?>|$)",
      RegexOption.IGNORE_CASE,
    )
    private val HTML_RAW_OPEN_RE = Regex("^ {0,3}<(script|pre|style|textarea)(?:[ \\t>]|$)", RegexOption.IGNORE_CASE)
    // A line that is one whole tag, of any name (kind 7).
    private val HTML_TAG_LINE_RE = Regex("^ {0,3}(?:<[A-Za-z][A-Za-z0-9-]*(?:\\s+[^<>]*)?/?>|</[A-Za-z][A-Za-z0-9-]*\\s*>)\\s*$")

    private const val INLINE_PATTERN =
      // 1: a backslash escape
      "\\\\([!-/:-@\\[-`{-~])" +
        // 2: inline code
        "|`([^`]+)`" +
        // 3: image alt, 4/5: its destination
        "|!\\[((?:\\\\.|[^\\]\\\\])*)\\]\\((?:<([^>\\n]+)>|([^)\\s]+))(?:\\s+(?:\"(?:\\\\.|[^\"\\\\])*\"|'(?:\\\\.|[^'\\\\])*'|\\((?:\\\\.|[^)\\\\])*\\)))?\\)" +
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
        "|(https?://[^\\s<>()]+)" +
        // 17: a character reference
        "|&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});"

    private val INLINE_RE = Regex(INLINE_PATTERN)

    // Used only by a document that defines link references, so no other pays for these.
    private val INLINE_REF_RE = Regex(
      INLINE_PATTERN +
        // 18: image alt, 19: its reference (absent or empty: the alt)
        "|!\\[((?:\\\\.|[^\\]\\\\])*)\\](?:\\[((?:\\\\.|[^\\]\\\\])*)\\])?" +
        // 20: link label, 21: its reference (empty: the label)
        "|\\[((?:\\\\.|[^\\]\\\\])+)\\]\\[([^\\]]*)\\]" +
        // 22: a label that is its own reference
        "|\\[((?:\\\\.|[^\\]\\\\])+)\\]",
    )

    private val ENTITIES = mapOf(
      "amp" to "&", "lt" to "<", "gt" to ">", "quot" to "\"", "apos" to "'", "nbsp" to "\u00a0",
      "copy" to "\u00a9", "reg" to "\u00ae", "trade" to "\u2122", "hellip" to "\u2026",
      "mdash" to "\u2014", "ndash" to "\u2013", "lsquo" to "\u2018", "rsquo" to "\u2019",
      "ldquo" to "\u201c", "rdquo" to "\u201d", "laquo" to "\u00ab", "raquo" to "\u00bb",
      "larr" to "\u2190", "rarr" to "\u2192", "uarr" to "\u2191", "darr" to "\u2193",
      "times" to "\u00d7", "middot" to "\u00b7", "bull" to "\u2022", "deg" to "\u00b0",
      "le" to "\u2264", "ge" to "\u2265", "ne" to "\u2260", "check" to "\u2713",
    )

    private val ENTITY_RE = Regex("&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[A-Za-z][A-Za-z0-9]{1,31});")

    private val IMAGE_DESTINATION_RE = Regex("${ESCAPE_RE.pattern}|${ENTITY_RE.pattern}")

    private fun decodeEntity(name: String): String? {
      if (!name.startsWith("#")) return ENTITIES[name]
      val hex = name.length > 1 && (name[1] == 'x' || name[1] == 'X')
      val codePoint = (if (hex) name.substring(2).toIntOrNull(16) else name.substring(1).toIntOrNull()) ?: return null
      if (codePoint <= 0 || codePoint > 0x10FFFF || codePoint in 0xD800..0xDFFF) return null
      return String(Character.toChars(codePoint))
    }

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
    private const val MAX_QUOTE_DEPTH = 8
    // An icon and the text it covers are one unbreakable unit, kept this narrow so a long token wraps.
    private const val ICON_RUN_EMS = 8f

    private class RenderContext(
      val style: MarkdownStyle,
      val links: DocumentLinks,
      val density: Float,
      /** `preserveSoftBreaks`: a paragraph's line breaks are drawn as typed. */
      val softBreaks: Boolean,
      val onImageLoaded: (() -> Unit)?,
      /** Link reference definitions by their label, lower case with single spaces. */
      val references: Map<String, String>,
    ) {
      val lineHeightPx = ceil(style.bodyLineHeight * density).toInt()
      val taskSourceLines = ArrayList<Int>()

      fun taskIndex(sourceLine: Int): Int {
        taskSourceLines.add(sourceLine)
        return taskSourceLines.lastIndex
      }
      var missingImages = false

      /** Changes when the same text would link elsewhere: other reference definitions, other variants. */
      val linkStamp = references.hashCode() * 31 + System.identityHashCode(links)
      val awaited = HashSet<String>()

      fun dp(value: Float): Int = (value * density).roundToInt()

      /** The document's own variant for `url`, else the first of the style's that matches it. */
      fun variantFor(url: String): LinkVariant? {
        links.byUrl[url]?.let { return it }
        for ((pattern, variant) in style.linkVariants) {
          if (pattern.matcher(url).find()) return variant
        }
        return null
      }

      fun reference(label: String): String? =
        if (references.isEmpty() || label.startsWith("^")) null else references[normalizeLabel(label)]
    }

    private fun normalizeLabel(label: String): String =
      label.trim().replace(WHITESPACE_RE, " ").lowercase(Locale.ROOT)

    private val WHITESPACE_RE = Regex("\\s+")

    private fun fenceOpening(trimmed: String): Boolean = trimmed.startsWith("```") || trimmed.startsWith("~~~")

    /** The document's `[label]: destination` lines outside fenced code, which draw nothing themselves. */
    /** `lines` without the markers of the quotes they are in, as the blocks inside a quote see them. */
    private fun withoutQuoteMarkers(lines: List<String>): List<String> = lines.map(::withoutQuoteMarkers)

    private fun withoutQuoteMarkers(line: String): String {
      var end = 0
      var column = 0
      var markerColumn = -1
      var padding = 0
      var literalStart = -1
      while (end < line.length) {
        val char = line[end]
        if (char == '>') {
          markerColumn = column
          padding = 0
          literalStart = -1
          column++
        } else if (char.isWhitespace()) {
          val width = if (char == '\t') 4 - column % 4 else 1
          column += width
          if (markerColumn >= 0 && literalStart < 0) {
            if (char != ' ' && char != '\t') {
              literalStart = end
              column -= markerColumn + 1 + minOf(padding, 1)
            } else {
              padding += width
              if (padding >= 5) {
                // quoteBody stops expanding tabs once the remaining indentation is code.
                literalStart = end + 1
                column -= markerColumn + 2
              }
            }
          }
        } else break
        end++
      }
      if (markerColumn < 0) return line
      return " ".repeat((padding - 1).coerceAtLeast(0)) +
        line.substring(if (literalStart >= 0) literalStart else end)
    }

    private fun collectReferences(source: List<String>): Map<String, String> {
      var references: HashMap<String, String>? = null
      var fence: String? = null
      var fenceQuoted = false
      var index = 0
      // A definition counts inside a quote too, and so does an HTML block there.
      val lines = withoutQuoteMarkers(source)
      while (index < lines.size) {
        val line = lines[index]
        val trimmed = line.trim()
        index++
        val open = fence
        if (open != null) {
          // A fence that opened outside a quote reads its lines as written: `> ~~~` is code there.
          val inFence = if (fenceQuoted) trimmed else source[index - 1].trim()
          if (inFence.length >= open.length && inFence.all { it == open[0] }) fence = null
          continue
        }
        if (fenceOpening(trimmed)) {
          fence = trimmed.takeWhile { it == trimmed[0] }
          fenceQuoted = line !== source[index - 1]
          continue
        }
        // An HTML block draws nothing, so what looks like a definition inside it defines nothing.
        if (trimmed.startsWith("<")) {
          val end = htmlBlockEnd(lines, index - 1)
          if (end > index) index = end
          continue
        }
        if (!line.contains("]:")) continue
        val match = LINK_REF_DEF_RE.matchEntire(line) ?: continue
        val label = match.groupValues[1]
        if (label.startsWith("^")) continue
        val map = references ?: HashMap<String, String>().also { references = it }
        map.putIfAbsent(normalizeLabel(label), match.groups[2]?.value ?: match.groupValues[3])
      }
      return references ?: emptyMap()
    }


    /**
     * The document's segments: text collects in `sb` until a code block or a table ends it. A quote
     * that such a block splits is styled in each piece of text, from `quoteStarts` on.
     */
    private class DocumentBuilder(val context: RenderContext) {
      val sb = SpannableStringBuilder()
      val segments = ArrayList<MarkdownSegment>()
      val quoteStarts = ArrayList<Int>()
      var pendingTop = 0
      var pendingBars = 0

      fun applyQuote(level: Int, start: Int, end: Int) {
        if (start >= end) return
        val style = context.style
        val indent = context.dp(QUOTE_INDENT_DP)
        setBaseColor(sb, start, end, style.blockquoteColor)
        sb.setSpan(LeadingMarginSpan.Standard(indent), start, end, EXCLUSIVE)
        sb.setSpan(
          QuoteBarSpan(style.blockquoteBorder, context.dp(QUOTE_BAR_DP).coerceAtLeast(2), level * indent),
          start,
          end,
          EXCLUSIVE,
        )
      }

      fun closeQuote() {
        val level = quoteStarts.size - 1
        applyQuote(level, quoteStarts.removeAt(level), sb.length)
      }

      fun emit(segment: MarkdownSegment) {
        segment.marginTop = pendingTop
        segment.barsAbove = pendingBars
        segment.linkStamp = context.linkStamp
        pendingTop = 0
        pendingBars = 0
        segments.add(segment)
      }

      fun flushText() {
        if (sb.isEmpty()) return
        // A gap that ends the text belongs above whatever follows it.
        var carriedTop = 0
        var carriedBars = 0
        val last = sb.length - 1
        val gap = sb.getSpans(last, sb.length, BlockGapSpan::class.java).firstOrNull()
        if (gap != null && sb[last] == '\n') {
          carriedTop = gap.heightPx
          carriedBars = gap.depth
          sb.removeSpan(gap)
          sb.delete(if (last > 0 && sb[last - 1] == '\n') last - 1 else last, sb.length)
        }
        if (sb.isNotEmpty()) {
          for (level in quoteStarts.indices) {
            applyQuote(level, quoteStarts[level].coerceAtMost(sb.length), sb.length)
          }
          var blockImages = NO_IMAGES
          val images = sb.getSpans(0, sb.length, MarkdownImageSpan::class.java)
          if (images.any { it.block }) {
            blockImages = images.filter { it.block }.toTypedArray()
            for (image in blockImages) {
              // What the line loses to the quotes and the list item around the image.
              val at = sb.getSpanStart(image)
              var margin = 0
              for (span in sb.getSpans(at, at + 1, LeadingMarginSpan::class.java)) {
                margin += span.getLeadingMargin(false)
              }
              image.leadingPx = margin
            }
          }
          emit(TextSegment(SpannedString(sb), blockImages))
        }
        pendingTop = carriedTop
        pendingBars = carriedBars
        for (level in quoteStarts.indices) quoteStarts[level] = 0
        sb.clear()
        sb.clearSpans()
      }
    }

    private val NO_IMAGES = emptyArray<MarkdownImageSpan>()

    private fun renderMarkdown(
      raw: String,
      style: MarkdownStyle,
      links: DocumentLinks,
      density: Float,
      softBreaks: Boolean,
      onImageLoaded: (() -> Unit)?,
    ): RenderedDocument {
      val lines = raw.replace("\r\n", "\n").replace('\r', '\n').split("\n")
      val references = if (raw.contains("]:")) collectReferences(lines) else emptyMap()
      val out = DocumentBuilder(RenderContext(style, links, density, softBreaks, onImageLoaded, references))
      renderBlocks(out, lines, 0)
      out.flushText()
      return RenderedDocument(out.segments, out.context.missingImages, out.context.taskSourceLines)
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
      fenceOpening(trimmed) ||
        trimmed.startsWith(">") ||
        HEADING_RE.matches(trimmed) ||
        HR_RE.matches(trimmed)

    /** Where the HTML block that starts at `start` ends, or `start` when that line starts none. */
    private fun htmlBlockEnd(lines: List<String>, start: Int, contentIndent: Int = 0): Int {
      val relativeIndent = (indentation(lines[start]) - contentIndent).coerceAtLeast(0)
      val trimmed = lines[start].trimStart()
      if (!trimmed.startsWith("<") || relativeIndent > 3) return start
      val line = " ".repeat(relativeIndent) + trimmed
      val closer = when {
        trimmed.startsWith("<!--") -> "-->"
        trimmed.startsWith("<?") -> "?>"
        trimmed.startsWith("<![CDATA[") -> "]]>"
        else -> HTML_RAW_OPEN_RE.find(line)?.let { "</${it.groupValues[1].lowercase(Locale.ROOT)}>" }
      }
      var end = start
      fun insideItem(index: Int) = contentIndent == 0 || lines[index].isBlank() || indentation(lines[index]) >= contentIndent
      if (closer != null) {
        // These end on the line that closes them, blank lines or not.
        while (end < lines.size && insideItem(end)) {
          if (lines[end].lowercase(Locale.ROOT).contains(closer)) return end + 1
          end++
        }
        return end
      }
      if (!HTML_BLOCK_RE.containsMatchIn(line) && !HTML_TAG_LINE_RE.matches(line)) return start
      while (end < lines.size && lines[end].isNotBlank() && insideItem(end)) end++
      return end
    }

    /** 1 or 2 when the paragraph that starts at `start` ends in a setext underline, else 0. */
    private fun setextLevel(lines: List<String>, start: Int): Int {
      var index = start + 1
      while (index < lines.size) {
        val line = lines[index]
        val trimmed = line.trim()
        if (trimmed.isEmpty()) return 0
        if ((trimmed[0] == '=' || trimmed[0] == '-') && SETEXT_RE.matches(line)) {
          return if (trimmed[0] == '=') 1 else 2
        }
        if (startsBlock(trimmed) || UL_RE.matches(line) || OL_RE.matches(line)) return 0
        index++
      }
      return 0
    }

    private fun columns(text: String, end: Int = text.length): Int {
      var column = 0
      for (index in 0 until end) column += if (text[index] == '\t') 4 - column % 4 else 1
      return column
    }

    private fun indentation(line: String): Int {
      var end = 0
      while (end < line.length && (line[end] == ' ' || line[end] == '\t')) end++
      return columns(line, end)
    }

    private fun quoteBody(line: String): String {
      val prefix = StringBuilder()
      var column = 0
      var end = 0
      var sawQuote = false
      var indent = -1
      // Resolve tab stops before dropping quote padding; code-body tabs remain literal.
      while (end < line.length && (!sawQuote || indent < 4) &&
        (line[end] == ' ' || line[end] == '\t' || line[end] == '>')) {
        val char = line[end++]
        val width = if (char == '\t') 4 - column % 4 else 1
        if (char == '\t') prefix.append(" ".repeat(width)) else prefix.append(char)
        column += width
        if (char == '>') {
          sawQuote = true
          indent = -1
        } else if (sawQuote) indent += width
      }
      return (prefix.toString().trimStart() + line.substring(end)).substring(1).removePrefix(" ")
    }

    private fun dropIndent(line: String, columns: Int): String {
      var index = 0
      var column = 0
      while (index < line.length && column < columns && (line[index] == ' ' || line[index] == '\t')) {
        column += if (line[index] == '\t') 4 - column % 4 else 1
        index++
      }
      return " ".repeat((column - columns).coerceAtLeast(0)) + line.substring(index)
    }

    private fun closingFence(lines: List<String>, start: Int): Int {
      val opener = lines[start].trim()
      val length = opener.takeWhile { it == opener[0] }.length
      var end = start + 1
      while (end < lines.size) {
        val candidate = lines[end].trim()
        if (candidate.length >= length && candidate.all { it == opener[0] }) break
        end++
      }
      return end
    }

    private fun indentedCodeEnd(lines: List<String>, start: Int, contentIndent: Int): Int {
      var end = start
      while (end < lines.size && (lines[end].isBlank() || indentation(lines[end]) >= contentIndent + 4)) end++
      return end
    }

    private fun tailOutsideTableParsing(lines: List<String>, depth: Int = 0): Boolean {
      val owners = ArrayList<TableMarker>()
      var index = 0
      while (index < lines.size) {
        val line = lines[index]
        val trimmed = line.trim()
        if (trimmed.isEmpty()) { index++; continue }
        val parsed = tableHeader(line, allowWidePadding = true)
        if (parsed?.markers.isNullOrEmpty()) {
          while (owners.lastOrNull()?.let { indentation(line) < it.content } == true) owners.removeAt(owners.lastIndex)
        }
        val content = owners.lastOrNull()?.content ?: 0
        if (fenceOpening(trimmed)) {
          val end = closingFence(lines, index)
          if (end >= lines.lastIndex) return true
          index = end + 1
          continue
        }
        if (trimmed.startsWith(">")) {
          val quoted = ArrayList<String>()
          while (index < lines.size && lines[index].trimStart().startsWith(">")) {
            val body = quoteBody(lines[index++])
            quoted.add(if (depth + 1 >= MAX_QUOTE_DEPTH) body.trimStart { it == '>' || it.isWhitespace() } else body)
          }
          if (index == lines.size) return tailOutsideTableParsing(quoted, depth + 1)
          continue
        }
        if (trimmed.startsWith("<")) {
          val end = htmlBlockEnd(lines, index, content)
          if (end == lines.size) return false
          if (end > index) { index = end; continue }
        }
        if (indentation(line) >= content + 4) {
          val end = indentedCodeEnd(lines, index, content)
          if (end == lines.size) return true
          index = end
          continue
        }
        for (marker in parsed?.markers.orEmpty()) {
          while (owners.lastOrNull()?.let { it.column >= marker.column } == true) owners.removeAt(owners.lastIndex)
          owners.add(marker)
        }
        if (startsTable(lines, index, content)) {
          val tableContent = parsed?.markers?.lastOrNull()?.content ?: content
          index += 2
          while (index < lines.size && isTableBodyRow(lines, index, tableContent)) index++
          if (index == lines.size) return false
          continue
        }
        index++
      }
      return false
    }

    private fun codeSegment(code: String, langHint: String, quoteDepth: Int, context: RenderContext, listIndent: Int = 0): CodeSegment {
      val style = context.style
      val body = SpannableStringBuilder(code.ifEmpty { " " })
      if (style.codeBlockLineHeight > 0f) {
        body.setSpan(
          SimpleLineHeightSpan(ceil(style.codeBlockLineHeight * context.density).toInt()),
          0,
          body.length,
          EXCLUSIVE,
        )
      }
      if (code.isNotEmpty()) applySyntaxHighlight(body, 0, code, langHint, style)
      return CodeSegment(
        code,
        languageName(langHint),
        SpannedString(body),
        quoteDepth,
        style.codeBlockFontSize * context.density,
        style.codeBlockColor,
        listIndent,
      )
    }

    /** `quoteDepth` is how many blockquotes hold these lines: what they draw is inset past the bars. */
    private fun renderBlocks(out: DocumentBuilder, lines: List<String>, quoteDepth: Int, sourceLineBase: Int = 0) {
      val context = out.context
      val sb = out.sb
      val style = context.style
      val density = context.density
      val quoteInset = quoteDepth * context.dp(QUOTE_INDENT_DP)
      var marginBottom = 0f
      var first = true
      var afterList = false
      var listContentMargin = 0
      data class ListItemIndent(val marker: Int, val content: Int, val margin: Int)
      val listIndents = ArrayList<ListItemIndent>()
      fun rememberListIndent(marker: Int, content: Int, margin: Int) {
        while (listIndents.lastOrNull()?.let { it.marker >= marker } == true) {
          listIndents.removeAt(listIndents.size - 1)
        }
        listIndents.add(ListItemIndent(marker, content, margin))
      }
      fun listOwner(at: Int, active: Boolean) = if (active) {
        val indent = indentation(lines[at])
        listIndents.lastOrNull { indent >= it.content }
      } else null
      fun isIndentedCode(at: Int, active: Boolean) = indentation(lines[at]) >= (listOwner(at, active)?.content ?: 0) + 4
      fun tableAt(at: Int, active: Boolean) = !isIndentedCode(at, active) && startsTable(lines, at, listOwner(at, active)?.content ?: 0)
      var i = 0

      // The margins between this block and the one before it in these lines, or -1 for the first.
      fun nextGap(marginTop: Float, marginAfter: Float): Int {
        val gap = if (first) -1 else context.dp(marginBottom + marginTop)
        first = false
        marginBottom = marginAfter
        return gap
      }

      // Two blocks of text are a blank line apart, as tall as the margins between them.
      fun beginText(marginTop: Float = 0f, marginAfter: Float = BLOCK_MARGIN_DP) {
        val gap = nextGap(marginTop, marginAfter)
        if (gap < 0) return
        if (sb.isEmpty()) {
          out.pendingTop = gap
          out.pendingBars = quoteDepth
          return
        }
        if (sb[sb.length - 1] != '\n') sb.append('\n')
        sb.append('\n')
        sb.setSpan(BlockGapSpan(gap, quoteDepth), sb.length - 1, sb.length, EXCLUSIVE)
      }

      // A code block or a table ends the text before it and is a segment of its own.
      fun beginView() {
        val gap = nextGap(FENCED_MARGIN_TOP_DP, FENCED_MARGIN_BOTTOM_DP)
        out.flushText()
        if (gap >= 0) {
          out.pendingTop = gap
          out.pendingBars = quoteDepth
        }
      }

      while (i < lines.size) {
        val line = lines[i]
        val trimmed = line.trim()

        if (trimmed.isEmpty()) {
          i++
          continue
        }

        // A block within an item does not end its list; source indentation does.
        if (listIndents.isNotEmpty()) {
          if (!UL_RE.matches(line) && !OL_RE.matches(line)) {
            val indent = indentation(line)
            while (listIndents.lastOrNull()?.let { indent < it.content } == true) {
              listIndents.removeAt(listIndents.lastIndex)
            }
          }
          afterList = listIndents.isNotEmpty()
        }

        // Fenced code block
        if (fenceOpening(trimmed)) {
          val fenceChar = trimmed[0]
          val fenceLength = trimmed.takeWhile { it == fenceChar }.length
          val fenceIndent = line.length - line.trimStart().length
          val langHint = trimmed.substring(fenceLength).trim().split(WHITESPACE_RE).firstOrNull().orEmpty()
          val codeLines = ArrayList<String>()
          i++
          val codeEnd = closingFence(lines, i - 1)
          while (i < codeEnd) {
            // A fence inside a list item is indented with it; its code is not.
            val codeLine = lines[i]
            var drop = 0
            while (drop < fenceIndent && drop < codeLine.length && codeLine[drop] == ' ') drop++
            codeLines.add(codeLine.substring(drop))
            i++
          }
          if (i < lines.size) i++
          beginView()
          out.emit(codeSegment(codeLines.joinToString("\n"), langHint, quoteDepth, context))
          afterList = false
          continue
        }

        // Thematic break
        if (HR_RE.matches(trimmed)) {
          beginText(BLOCK_MARGIN_DP)
          val start = sb.length
          sb.append(" ")
          sb.setSpan(
            DividerSpan(style.hrColor, context.dp(1f).coerceAtLeast(1), quoteInset),
            start,
            sb.length,
            EXCLUSIVE,
          )
          afterList = false
          i++
          continue
        }

        // Heading
        val heading = HEADING_RE.matchEntire(trimmed)
        if (heading != null) {
          beginText(BLOCK_MARGIN_DP)
          val level = heading.groupValues[1].length.coerceIn(1, 6)
          val start = sb.length
          appendInline(sb, heading.groupValues[2], context)
          styleHeading(sb, start, level, context)
          afterList = false
          i++
          continue
        }

        // Blockquote: its lines without their markers are blocks of their own, a nested quote among them.
        if (trimmed.startsWith(">")) {
          val quoted = ArrayList<String>()
          val quotedSourceStart = sourceLineBase + i
          while (i < lines.size) {
            val candidate = lines[i].trimStart()
            if (!candidate.startsWith(">")) break
            val body = quoteBody(lines[i])
            // Past this depth the markers are dropped, so a line of them cannot exhaust the stack.
            quoted.add(if (quoteDepth + 1 >= MAX_QUOTE_DEPTH) body.trimStart { it == '>' || it.isWhitespace() } else body)
            i++
          }
          beginText()
          out.quoteStarts.add(sb.length)
          renderBlocks(out, quoted, quoteDepth + 1, quotedSourceStart)
          out.closeQuote()
          afterList = false
          continue
        }

        // HTML block: drawn by neither iOS nor the React Native app, which show only its absence.
        if (trimmed[0] == '<') {
          val end = htmlBlockEnd(lines, i, listOwner(i, afterList)?.content ?: 0)
          if (end > i) {
            i = end
            continue
          }
        }

        // A link reference definition draws nothing.
        if (trimmed[0] == '[' && context.references.isNotEmpty() && LINK_REF_DEF_RE.matches(line)) {
          i++
          continue
        }

        val continuationIndent = indentation(line)
        val continuationOwner = if (afterList) listIndents.lastOrNull { continuationIndent >= it.content } else null
        val codePrefix = continuationOwner?.content ?: 0
        if (continuationIndent >= codePrefix + 4) {
          afterList = continuationOwner != null
          val codeLines = ArrayList<String>()
          val codeEnd = indentedCodeEnd(lines, i, codePrefix)
          while (i < codeEnd) {
            codeLines.add(dropIndent(lines[i], codePrefix + 4))
            i++
          }
          while (codeLines.isNotEmpty() && codeLines[codeLines.size - 1].isBlank()) codeLines.removeAt(codeLines.size - 1)
          beginView()
          out.emit(codeSegment(codeLines.joinToString("\n"), "", quoteDepth, context, continuationOwner?.margin ?: 0))
          continue
        }

        // Markdown table
        if (tableAt(i, afterList)) {
          val parsedHeader = tableHeader(line)!!
          val owner = continuationOwner
          val tableInList = parsedHeader.markers.isNotEmpty() || owner != null
          val tableContent = parsedHeader.markers.lastOrNull()?.content ?: owner?.content ?: 0
          val tableListDepth = ((parsedHeader.markers.lastOrNull()?.column ?: owner?.marker ?: 0) / 2).coerceAtMost(4)
          val tableStart = i
          if (parsedHeader.markers.isNotEmpty()) {
            if (!afterList) listIndents.clear()
            beginText()
            for ((markerIndex, marker) in parsedHeader.markers.withIndex()) {
              if (markerIndex > 0) sb.append('\n')
              val markerStart = sb.length
              val task = markerIndex == parsedHeader.markers.lastIndex && parsedHeader.checked != null
              val depth = (marker.column / 2).coerceAtMost(4)
              sb.append(when {
                task -> if (parsedHeader.checked == true) "☑ " else "☐ "
                marker.number == null -> if (depth > 0) "◦ " else "• "
                else -> "${marker.number}. "
              })
              sb.setSpan(
                if (task) TaskCheckboxSpan(
                  context.taskIndex(sourceLineBase + i), parsedHeader.text.trim(), parsedHeader.checked == true,
                  style.taskCheckedColor, style.taskBorderColor, style.taskCheckmarkColor, density,
                ) else ForegroundColorSpan(style.bulletColor),
                markerStart, sb.length, EXCLUSIVE,
              )
              val indent = context.dp((depth * 14).toFloat())
              listContentMargin = indent + context.dp(if (task) TASK_MARKER_DP else 16f)
              rememberListIndent(marker.column, marker.content, listContentMargin)
              sb.setSpan(LeadingMarginSpan.Standard(indent, listContentMargin), markerStart, sb.length, EXCLUSIVE)
            }
          } else if (owner != null) {
            listContentMargin = owner.margin
            while (listIndents.lastOrNull()?.let { it.marker > owner.marker } == true) {
              listIndents.removeAt(listIndents.size - 1)
            }
          }
          val header = splitTableRow(parsedHeader.text)
          val alignments = splitTableRow(lines[i + 1].trim()).map { cell ->
            when {
              cell.startsWith(":") && cell.endsWith(":") -> Layout.Alignment.ALIGN_CENTER
              cell.endsWith(":") -> Layout.Alignment.ALIGN_OPPOSITE
              else -> Layout.Alignment.ALIGN_NORMAL
            }
          }
          val columns = ArrayList<Layout.Alignment>(header.size)
          for (column in header.indices) columns.add(alignments.getOrNull(column) ?: Layout.Alignment.ALIGN_NORMAL)
          val rows = ArrayList<List<CharSequence>>()
          rows.add(
            header.map { cell ->
              val text = SpannableStringBuilder()
              appendInline(text, cell, context, false)
              text.setSpan(StyleSpan(Typeface.BOLD), 0, text.length, EXCLUSIVE)
              setBaseColor(text, 0, text.length, style.strongColor)
              SpannedString(text)
            },
          )
          i += 2
          while (i < lines.size && isTableBodyRow(lines, i, tableContent)) {
            rows.add(
              splitTableRow(lines[i].trim()).take(columns.size).map { cell ->
                val text = SpannableStringBuilder()
                appendInline(text, cell, context, false)
                SpannedString(text)
              },
            )
            i++
          }
          beginView()
          out.emit(TableSegment(lines.subList(tableStart, i).joinToString("\n"), rows, columns, quoteDepth, style, density, context.dp((tableListDepth * 14).toFloat())))
          afterList = tableInList
          continue
        }

        // Unordered or ordered list block
        if (UL_RE.matches(line) || OL_RE.matches(line)) {
          if (!afterList) listIndents.clear()
          beginText()
          val listStart = sb.length
          var itemStart = -1
          var itemIndent = 0
          var itemMargin = 0
          fun closeItem() {
            if (itemStart < 0) return
            sb.setSpan(LeadingMarginSpan.Standard(itemIndent, itemMargin), itemStart, sb.length, EXCLUSIVE)
            itemStart = -1
          }
          var itemBreak = false
          // An indented line continues the item above it.
          fun continuesItem(at: Int): Boolean {
            val next = lines.getOrNull(at) ?: return false
            return next.isNotBlank() &&
              indentation(next) >= 2 &&
              (isIndentedCode(at, true) || (!UL_RE.matches(next) &&
                !OL_RE.matches(next) && !startsBlock(next.trim())))
          }
          while (i < lines.size) {
            val cur = lines[i]
            val u = UL_RE.matchEntire(cur)
            val o = if (u == null) OL_RE.matchEntire(cur) else null
            val sourceIndent = indentation(cur)
            if (tableAt(i, true)) break
            if ((itemStart >= 0 && isIndentedCode(i, true)) || (u == null && o == null)) {
              if (itemStart < 0 || !continuesItem(i)) break
              if (itemBreak || context.softBreaks) {
                // The line after a break is a paragraph of its own, which hangs at the item's text.
                closeItem()
                sb.append('\n')
                itemStart = sb.length
                itemIndent = itemMargin
              } else {
                sb.append(' ')
              }
              val drawn = markdownLine(cur, continuesItem(i + 1))
              itemBreak = drawn.hardBreak
              appendInline(sb, drawn.text, context, false)
              i++
              continue
            }
            closeItem()
            if (sb.length > listStart) sb.append('\n')
            itemStart = sb.length
            val indentDepth = (columns(u?.groupValues?.get(1) ?: o?.groupValues?.get(1) ?: "") / 2).coerceAtMost(4)
            val bodyRaw = u?.groupValues?.get(2) ?: o?.groupValues?.get(3) ?: ""
            val task = if (u != null) TASK_RE.matchEntire(bodyRaw) else null
            val checked = task != null && task.groupValues[1].equals("x", true)
            val marker = when {
              task != null -> if (checked) "☑ " else "☐ "
              u != null -> if (indentDepth > 0) "◦ " else "• "
              else -> "${o!!.groupValues[2]}. "
            }
            itemIndent = context.dp((indentDepth * 14).toFloat())
            itemMargin = itemIndent + context.dp(if (task != null) TASK_MARKER_DP else 16f)
            listContentMargin = itemMargin
            rememberListIndent(
              columns(u?.groupValues?.get(1) ?: o!!.groupValues[1]),
              columns(cur, cur.length - bodyRaw.length),
              itemMargin,
            )
            val body = task?.groupValues?.get(2) ?: bodyRaw
            sb.append(marker)
            sb.setSpan(
              if (task != null) {
                TaskCheckboxSpan(
                  context.taskIndex(sourceLineBase + i),
                  body.trim(),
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
            val drawn = markdownLine(body, continuesItem(i + 1))
            itemBreak = drawn.hardBreak
            appendInline(sb, drawn.text, context)
            i++
          }
          closeItem()
          sb.setSpan(SimpleLineHeightSpan(context.lineHeightPx), listStart, sb.length, EXCLUSIVE)
          afterList = true
          continue
        }

        if (continuationOwner != null) {
          listContentMargin = continuationOwner.margin
          while (listIndents.lastOrNull()?.let { it.marker > continuationOwner.marker } == true) {
            listIndents.removeAt(listIndents.size - 1)
          }
        }
        // Paragraph: its lines run on, unless one ends in a hard break (two spaces or a backslash).
        // One that ends in a line of `=` or `-` is a heading.
        val setext = setextLevel(lines, i)
        beginText(if (setext > 0) BLOCK_MARGIN_DP else 0f)
        val continuationMargin = continuationOwner?.margin ?: 0
        afterList = continuationOwner != null
        val paraStart = sb.length
        var hardBreak = false
        while (i < lines.size) {
          val cur = lines[i]
          val curTrim = cur.trim()
          if (setext > 0 && sb.length > paraStart && SETEXT_RE.matches(cur)) {
            i++
            break
          }
          if (curTrim.isEmpty() || startsBlock(curTrim) || UL_RE.matches(cur) || OL_RE.matches(cur)) {
            break
          }
          if (sb.length > paraStart) sb.append(if (hardBreak || context.softBreaks) '\n' else ' ')
          val next = lines.getOrNull(i + 1)
          val continues = next != null &&
            next.isNotBlank() &&
            !startsBlock(next.trim()) &&
            !UL_RE.matches(next) &&
            !OL_RE.matches(next)
          val drawn = markdownLine(cur, continues)
          hardBreak = drawn.hardBreak
          // An image that is all there is to its paragraph fills the line; beside text it is an icon.
          val alone = sb.length == paraStart && !continues
          appendInline(sb, drawn.text, context, alone)
          i++
        }
        if (sb.length > paraStart) {
          if (continuationMargin > 0) sb.setSpan(LeadingMarginSpan.Standard(continuationMargin, continuationMargin), paraStart, sb.length, EXCLUSIVE)
          if (setext > 0) {
            styleHeading(sb, paraStart, setext, context)
          } else {
            sb.setSpan(SimpleLineHeightSpan(context.lineHeightPx), paraStart, sb.length, EXCLUSIVE)
          }
        }
      }
    }

    private fun styleHeading(sb: SpannableStringBuilder, start: Int, level: Int, context: RenderContext) {
      val style = context.style
      val end = sb.length
      val sizePx = (style.headingSizes[level - 1] * context.density).roundToInt()
      sb.setSpan(AbsoluteSizeSpan(sizePx, false), start, end, EXCLUSIVE)
      sb.setSpan(StyleSpan(Typeface.BOLD), start, end, EXCLUSIVE)
      setBaseColor(sb, start, end, style.strongColor)
    }

    /** GFM separates unescaped pipes even inside code spans. */
    private fun splitTableRow(line: String): List<String> {
      val trimmed = line.trim()
      val cells = ArrayList<String>()
      val cell = StringBuilder()
      var backslashes = 0
      var index = if (trimmed.startsWith("|")) 1 else 0
      while (index < trimmed.length) {
        val char = trimmed[index]
        if (char == '|' && backslashes % 2 == 0) {
          cells.add(cell.toString().trim())
          cell.setLength(0)
        } else {
          if (char == '|' && backslashes % 2 == 1) cell.setLength(cell.length - 1)
          cell.append(char)
        }
        backslashes = if (char == '\\') backslashes + 1 else 0
        index++
      }
      if (cell.isNotBlank() || !trimmed.endsWith("|")) cells.add(cell.toString().trim())
      return cells
    }

    private fun isTableRow(markdown: String, start: Int, end: Int): Boolean {
      var first = start
      while (first < end && (markdown[first] == ' ' || markdown[first] == '\t' || markdown[first] == '>')) first++
      return first < end && markdown[first] == '|'
    }

    /**
     * `markdown` without the end of a table that is still arriving, which would be drawn as text:
     * a last row that has not reached its closing pipe, and a header whose separator is not there yet.
     */
    private fun withoutUnfinishedTableRow(markdown: String): String {
      var end = markdown.length
      if (end == 0 || markdown.indexOf('|') < 0) return markdown
      val candidateEnd = markdown.indexOfLast { !it.isWhitespace() } + 1
      var candidateStart = candidateEnd
      while (candidateStart > 0 && markdown[candidateStart - 1] != '\r' && markdown[candidateStart - 1] != '\n') candidateStart--
      if (isTableRow(markdown, candidateStart, candidateEnd)) {
        val mayBeCode = markdown.contains("```") || markdown.contains("~~~") ||
          indentation(withoutQuoteMarkers(markdown.substring(candidateStart, candidateEnd))) >= 4
        if (mayBeCode && tailOutsideTableParsing(markdown.split("\r\n", "\r", "\n"))) return markdown
      }
      fun lineStart(before: Int): Int {
        var at = before
        while (at >= 0 && markdown[at] != '\r' && markdown[at] != '\n') at--
        return at + 1
      }
      val ownerContentByLine by lazy {
        val content = HashMap<Int, Int>()
        val owners = ArrayList<TableMarker>()
        var offset = 0
        var quoteDepth = -1
        for (raw in markdown.split("\r\n", "\r", "\n")) {
          val start = offset
          offset += raw.length
          offset += if (markdown.getOrNull(offset) == '\r' && markdown.getOrNull(offset + 1) == '\n') 2 else 1
          if (raw.isBlank()) continue
          val depth = TASK_QUOTE_PREFIX_RE.find(raw)!!.value.count { it == '>' }
          if (depth != quoteDepth) owners.clear()
          quoteDepth = depth
          val body = withoutQuoteMarkers(raw)
          if (body.isBlank()) continue
          val indent = indentation(body)
          while (owners.lastOrNull()?.let { it.content > indent } == true) owners.removeAt(owners.lastIndex)
          content[start] = owners.lastOrNull()?.content ?: 0
          for (marker in tableHeader(body)?.markers.orEmpty()) {
            while (owners.lastOrNull()?.let { it.column >= marker.column } == true) owners.removeAt(owners.lastIndex)
            owners.add(marker)
          }
        }
        content
      }
      fun tailTableContent(headerStart: Int, headerEnd: Int, delimiterStart: Int, delimiterEnd: Int): Int? {
        val rawHeader = markdown.substring(headerStart, headerEnd)
        val headerPrefix = TASK_QUOTE_PREFIX_RE.find(rawHeader)!!.value
        val rawDelimiter = markdown.substring(delimiterStart, delimiterEnd)
        val delimiterPrefix = TASK_QUOTE_PREFIX_RE.find(rawDelimiter)!!.value
        if (headerPrefix.count { it == '>' } != delimiterPrefix.count { it == '>' }) return null
        val header = withoutQuoteMarkers(rawHeader)
        val delimiter = withoutQuoteMarkers(rawDelimiter)
        val parsed = tableHeader(header) ?: return null
        if (!isTableSyntax(parsed.text, delimiter.trim())) return null
        val ownerContent = if (parsed.markers.isEmpty()) ownerContentByLine[headerStart] ?: 0 else 0
        return if (startsTable(listOf(header, delimiter), 0, ownerContent)) {
          parsed.markers.lastOrNull()?.content ?: ownerContent
        } else null
      }
      val lastStart = lineStart(end - 1)
      var previousEnd = lastStart - 1
      if (previousEnd > 0 && markdown[previousEnd] == '\n' && markdown[previousEnd - 1] == '\r') previousEnd--
      val previousStart = lineStart(previousEnd - 1)
      val delimiter = previousEnd > 0 && tailTableContent(previousStart, previousEnd, lastStart, end) != null
      if (isTableRow(markdown, lastStart, end) && !delimiter) {
        var rowEnd = end
        while (rowEnd > lastStart && markdown[rowEnd - 1].isWhitespace()) rowEnd--
        if (rowEnd - lastStart < 2 || !isTablePipe(markdown, rowEnd - 1)) end = lastStart
      }
      var textEnd = end
      while (textEnd > 0 && markdown[textEnd - 1].isWhitespace()) textEnd--
      if (textEnd > 0) {
        val rowStart = lineStart(textEnd - 1)
        if (isTableRow(markdown, rowStart, textEnd)) {
          fun precedingEnd(start: Int): Int {
            val before = start - 1
            return if (before > 0 && markdown[before] == '\n' && markdown[before - 1] == '\r') before - 1 else before
          }
          var delimiterEnd = precedingEnd(rowStart)
          var delimiterStart = lineStart(delimiterEnd - 1)
          val row = markdown.substring(rowStart, textEnd)
          val quoteDepth = TASK_QUOTE_PREFIX_RE.find(row)!!.value.count { it == '>' }
          val body = ArrayList<String>()
          body.add(withoutQuoteMarkers(row))
          var admitted = delimiterEnd > 0 && tailTableContent(delimiterStart, delimiterEnd, rowStart, textEnd) != null
          while (!admitted && delimiterEnd > 0) {
            val raw = markdown.substring(delimiterStart, delimiterEnd)
            val prefix = TASK_QUOTE_PREFIX_RE.find(raw)!!.value
            if (withoutQuoteMarkers(raw).isBlank() || prefix.count { it == '>' } != quoteDepth) break
            val headerEnd = precedingEnd(delimiterStart)
            if (headerEnd < 0) break
            val headerStart = lineStart(headerEnd - 1)
            val content = tailTableContent(headerStart, headerEnd, delimiterStart, delimiterEnd)
            if (content != null) {
              val lines = body.asReversed()
              admitted = lines.indices.all { isTableBodyRow(lines, it, content) }
              break
            }
            body.add(withoutQuoteMarkers(raw))
            delimiterEnd = headerEnd
            delimiterStart = headerStart
          }
          if (!admitted) end = rowStart
        }
      }
      return if (end == markdown.length) markdown else markdown.substring(0, end)
    }

    private class ToggledTask(val markdown: String, val checked: Boolean, val text: String)

    /** The rendered task's original line distinguishes duplicate labels from code samples. */
    private fun toggleTaskItem(markdown: String, sourceLine: Int, checked: Boolean, text: String): ToggledTask? {
      val source = markdown.split("\r\n", "\r", "\n")
      val line = source.getOrNull(sourceLine) ?: return null
      val prefix = TASK_QUOTE_PREFIX_RE.find(line)!!.value.length
      val header = tableHeader(line.substring(prefix), allowWidePadding = true) ?: return null
      val box = header.checkbox ?: return null
      if (header.checked != checked || header.text.trim() != text) return null
      var offset = 0
      for (at in 0 until sourceLine) {
        offset += source[at].length
        offset += if (markdown.getOrNull(offset) == '\r' && markdown.getOrNull(offset + 1) == '\n') 2 else 1
      }
      val start = offset + prefix + box
      return ToggledTask(
        markdown.substring(0, start) + (if (checked) " " else "x") + markdown.substring(start + 1),
        !checked,
        text,
      )
    }

    private val TASK_QUOTE_PREFIX_RE = Regex("^(?:[ \t]*>[ \t]?)*")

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
      val destination = variant?.destination ?: url
      val appearance = if (destination != url) context.variantFor(destination) ?: variant else variant
      val color = appearance?.color ?: style.linkColor
      val icon = if (variant?.preserveLabel == true) null else loadIcon(appearance?.icon)
      val pill = if (variant?.preserveLabel == true) null else appearance?.pill
      if (variant != null && pill != null) {
        val shown = pill.label.ifEmpty { label }
        sb.append(shown)
        sb.setSpan(
          MarkdownPillLinkSpan(
            url,
            shown,
            color,
            icon,
            appearance?.iconTint,
            pill.padHDp * context.density,
            destination,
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
          MarkdownLinkIconSpan(icon, appearance?.iconTint, color, style.linkUnderline),
          start + iconStart,
          start + iconRunEnd(label, iconStart, style.bodyFontSize * context.density),
          EXCLUSIVE,
        )
      }
      sb.setSpan(MarkdownLinkSpan(url, color, style.linkUnderline, destination), start, sb.length, EXCLUSIVE)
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

    /** `allowBlockImage`: an image that is all of `input` fills its line instead of sitting in it. */
    private fun appendInline(
      sb: SpannableStringBuilder,
      input: String,
      context: RenderContext,
      allowBlockImage: Boolean = true,
    ) {
      val style = context.style
      val density = context.density
      val withReferences = context.references.isNotEmpty()
      var cursor = 0
      for (match in (if (withReferences) INLINE_REF_RE else INLINE_RE).findAll(input)) {
        if (match.range.first > cursor) appendText(sb, input, cursor, match.range.first, context)
        val escaped = match.groups[1]?.value
        val codeText = match.groups[2]?.value
        var imgAlt = match.groups[3]?.value
        var imgUrl = match.groups[4]?.value ?: match.groups[5]?.value
        var linkLabel = match.groups[6]?.value
        var linkUrl = match.groups[7]?.value ?: match.groups[8]?.value
        val bold = match.groups[9]?.value ?: match.groups[10]?.value
        val strike = match.groups[11]?.value
        val italic = match.groups[12]?.value ?: match.groups[13]?.value
        val autolink = match.groups[14]?.value
        val mailAutolink = match.groups[15]?.value
        val bareUrl = match.groups[16]?.value
        val entity = match.groups[17]?.value
        var unresolved = false
        if (withReferences) {
          val refImageAlt = match.groups[18]?.value
          val refLabel = match.groups[20]?.value ?: match.groups[22]?.value
          if (refImageAlt != null) {
            val reference = match.groups[19]?.value.orEmpty().ifEmpty { refImageAlt }
            imgUrl = context.reference(reference)
            imgAlt = refImageAlt
            unresolved = imgUrl == null
          } else if (refLabel != null) {
            val reference = match.groups[21]?.value.orEmpty().ifEmpty { refLabel }
            linkUrl = context.reference(reference)
            linkLabel = refLabel
            unresolved = linkUrl == null
          }
        }

        val start = sb.length
        when {
          // A label with no definition is the text it was written as.
          unresolved -> appendText(sb, input, match.range.first, match.range.last + 1, context)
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
            val imageUrl = imgUrl.replace(IMAGE_DESTINATION_RE) {
              it.groups[1]?.value ?: decodeEntity(it.groupValues[2]) ?: it.value
            }
            // One wait per image and render, however often the document shows it.
            val bitmap = requestImage(imageUrl, if (context.awaited.add(imageUrl)) context.onImageLoaded else null)
            if (bitmap == null) context.missingImages = true
            sb.append("\uFFFC")
            sb.setSpan(
              MarkdownImageSpan(
                url = imageUrl,
                alt = imgAlt?.replace(IMAGE_DESTINATION_RE) {
                  it.groups[1]?.value ?: decodeEntity(it.groupValues[2]) ?: it.value
                }?.takeIf { it.isNotEmpty() } ?: "image",
                bitmap = bitmap,
                block = allowBlockImage && match.value.length == input.trim().length,
                maxHeightPx = style.imageMaxHeight * density,
                inlineSizePx = style.inlineImageSize * density,
                density = density,
                placeholderBg = style.codeBlockBg,
                placeholderFg = style.blockquoteColor,
              ),
              start,
              sb.length,
              EXCLUSIVE,
            )
          }
          linkLabel != null && linkUrl != null -> {
            val label = if (linkLabel.contains('\\')) linkLabel.replace(ESCAPE_RE, "\$1") else linkLabel
            appendLink(sb, label, linkUrl, context)
          }
          bold != null -> {
            appendInline(sb, bold, context, false)
            val end = sb.length
            sb.setSpan(StyleSpan(Typeface.BOLD), start, end, EXCLUSIVE)
            setBaseColor(sb, start, end, style.strongColor)
          }
          strike != null -> {
            appendInline(sb, strike, context, false)
            val end = sb.length
            sb.setSpan(StrikethroughSpan(), start, end, EXCLUSIVE)
            setBaseColor(sb, start, end, style.strikethroughColor)
          }
          italic != null -> {
            appendInline(sb, italic, context, false)
            sb.setSpan(StyleSpan(Typeface.ITALIC), start, sb.length, EXCLUSIVE)
          }
          autolink != null -> appendLink(sb, autolink, autolink, context)
          mailAutolink != null -> appendLink(sb, mailAutolink, "mailto:$mailAutolink", context)
          bareUrl != null -> {
            val cleaned = bareUrl.trimEnd('.', ',', ';', ':', ')', ']')
            appendLink(sb, cleaned, cleaned, context)
            if (cleaned.length < bareUrl.length) sb.append(bareUrl, cleaned.length, bareUrl.length)
          }
          entity != null -> sb.append(decodeEntity(entity) ?: match.value)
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

    /** The code block header's name for a fence's language, as the enriched-markdown renderer has them. */
    private fun languageName(hint: String): String = LANGUAGE_NAMES[hint.lowercase(Locale.ROOT)] ?: hint

    private val LANGUAGE_NAMES = mapOf(
      "bash" to "Bash", "c" to "C", "cc" to "C++", "cpp" to "C++", "cs" to "C#", "csharp" to "C#",
      "css" to "CSS", "cxx" to "C++", "dockerfile" to "Dockerfile", "go" to "Go", "golang" to "Go",
      "graphql" to "GraphQL", "html" to "HTML", "java" to "Java", "javascript" to "JavaScript",
      "js" to "JavaScript", "json" to "JSON", "jsx" to "JSX", "markdown" to "Markdown",
      "md" to "Markdown", "objc" to "Objective-C", "objectivec" to "Objective-C", "php" to "PHP",
      "py" to "Python", "python" to "Python", "rb" to "Ruby", "rs" to "Rust", "ruby" to "Ruby",
      "rust" to "Rust", "scss" to "SCSS", "sh" to "Shell", "shell" to "Shell", "sql" to "SQL",
      "swift" to "Swift", "toml" to "TOML", "ts" to "TypeScript", "tsx" to "TSX",
      "typescript" to "TypeScript", "xml" to "XML", "yaml" to "YAML", "yml" to "YAML", "zsh" to "Zsh",
    )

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

internal class LinkPill(val label: String, val padHDp: Float)

internal data class LinkMenuItem(val id: String, val label: String, val disabled: Boolean)

/** How a link is drawn: with a `pill` as one unbreakable box, else as its own text behind the icon. */
internal class LinkVariant(
  val destination: String?,
  val preserveLabel: Boolean,
  val color: Int?,
  val icon: String,
  val iconTint: ColorFilter?,
  val pill: LinkPill?,
)

/** One document's `linksJson`: its links' variants by URL, and the plain text it links (mentions). */
internal class DocumentLinks(val byUrl: Map<String, LinkVariant>, val textPattern: Pattern?) {
  companion object {
    val NONE = DocumentLinks(emptyMap(), null)
  }
}

internal data class SyntaxColors(
  val keyword: Int = 0xFFCF222E.toInt(),
  val string: Int = 0xFF0A3069.toInt(),
  val number: Int = 0xFF0550AE.toInt(),
  val comment: Int = 0xFF6E7781.toInt(),
  val type: Int = 0xFF953800.toInt(),
)

internal data class MarkdownStyle(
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
  val codeBlockLineHeight: Float = 0f,
  val codeBlockPadding: Float = 12f,
  val blockBorderWidth: Float = 1f / 3f,
  val tableHeaderBg: Int = 0xFFF4F4F5.toInt(),
  val tableCellPaddingH: Float = 10f,
  val tableCellPaddingV: Float = 7f,
  val imageMaxHeight: Float = 480f,
  val inlineImageSize: Float = 20f,
  val copyLabel: String = "Copy",
  val copiedLabel: String = "Copied",
) {
  companion object {
    val DEFAULT = MarkdownStyle()
  }
}

internal class MarkdownLinkSpan(
  val url: String,
  private val color: Int,
  private val underline: Boolean,
  val destination: String = url,
) : ClickableSpan() {
  // The view that draws the link finds it under a touch itself, so no movement method calls this.
  override fun onClick(widget: View) = Unit

  override fun updateDrawState(ds: TextPaint) {
    ds.color = color
    ds.isUnderlineText = underline
  }
}

// The icon is a square of the text's size, followed by a quarter of it as a gap.
private const val ICON_SLOT_RATIO = 1.25f
// The blockquote's BorderWidth and GapWidth.
internal const val QUOTE_BAR_DP = 2f
internal const val QUOTE_INDENT_DP = 14f
// A task item's 14 dp checkbox and the gap after it.
private const val TASK_BOX_DP = 14f
private const val TASK_MARKER_DP = 22f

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

private var mediumRegular: Typeface? = null
private var mediumItalic: Typeface? = null

/** The medium weight of the system face; made once, as every chip on the main thread asks for it. */
private fun mediumTypeface(run: Typeface?): Typeface {
  val italic = run != null && run.isItalic
  (if (italic) mediumItalic else mediumRegular)?.let { return it }
  val made = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
    Typeface.create(Typeface.DEFAULT, 500, italic)
  } else {
    Typeface.create("sans-serif-medium", if (italic) Typeface.ITALIC else Typeface.NORMAL)
  }
  if (italic) mediumItalic = made else mediumRegular = made
  return made
}

/** A link as one unbreakable box: its icon, then `label` in place of the link's text. */
internal class MarkdownPillLinkSpan(
  val url: String,
  private val label: String,
  private val color: Int,
  private val icon: Bitmap?,
  private val iconTint: ColorFilter?,
  private val padHPx: Float,
  val destination: String = url,
) : ReplacementSpan() {
  private val textPaint = TextPaint(Paint.ANTI_ALIAS_FLAG)

  // The run's paint carries the size of the text around the pill, and its weight where that is
  // bold (a heading); elsewhere a chip's label is medium, as on iOS.
  private fun labelPaint(source: Paint): TextPaint {
    textPaint.set(source)
    val run = source.typeface
    if (run == null || !run.isBold) textPaint.typeface = mediumTypeface(run)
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
internal class TaskCheckboxSpan(
  val index: Int,
  /** The item's markdown, by which a tap finds its line again. */
  val source: String,
  val checked: Boolean,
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
    // In a right-to-left item the text is on the left, so the gap is too.
    val rtl = text != null && end < text.length &&
      Character.getDirectionality(text[end]).let {
        it == Character.DIRECTIONALITY_RIGHT_TO_LEFT || it == Character.DIRECTIONALITY_RIGHT_TO_LEFT_ARABIC
      }
    val left = if (rtl) x + (TASK_MARKER_DP - TASK_BOX_DP) * density else x
    if (!checked) {
      boxPaint.style = Paint.Style.STROKE
      boxPaint.strokeWidth = stroke
      boxPaint.color = borderColor
      box.set(left + stroke / 2f, boxTop + stroke / 2f, left + size - stroke / 2f, boxTop + size - stroke / 2f)
      canvas.drawRoundRect(box, radius, radius, boxPaint)
      return
    }
    boxPaint.style = Paint.Style.FILL
    boxPaint.color = checkedColor
    box.set(left, boxTop, left + size, boxTop + size)
    canvas.drawRoundRect(box, radius, radius, boxPaint)
    checkmark.rewind()
    checkmark.moveTo(left + size * 0.25f, boxTop + size * 0.52f)
    checkmark.lineTo(left + size * 0.43f, boxTop + size * 0.70f)
    checkmark.lineTo(left + size * 0.76f, boxTop + size * 0.32f)
    boxPaint.style = Paint.Style.STROKE
    boxPaint.strokeWidth = stroke
    boxPaint.strokeCap = Paint.Cap.ROUND
    boxPaint.strokeJoin = Paint.Join.ROUND
    boxPaint.color = checkmarkColor
    canvas.drawPath(checkmark, boxPaint)
  }
}

/**
 * An image the text draws. One that is all of its paragraph or list item fills the line, up to
 * `maxHeightPx`, at its own aspect ratio; one beside text is an icon of the line's height.
 */
internal class MarkdownImageSpan(
  val url: String,
  val alt: String,
  val bitmap: Bitmap?,
  val block: Boolean,
  private val maxHeightPx: Float,
  private val inlineSizePx: Float,
  private val density: Float,
  placeholderBg: Int,
  placeholderFg: Int,
) : ReplacementSpan() {
  /** What its line loses to the margins around it, and the width its text view was last offered. */
  var leadingPx = 0
  var availablePx = 0
  private val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val textPaint = Paint(Paint.ANTI_ALIAS_FLAG)
  private val bitmapPaint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
  private val rect = RectF()

  init {
    bgPaint.color = placeholderBg
    textPaint.color = placeholderFg
    textPaint.textSize = 12f * density
  }

  private fun loaded(): Bitmap? = bitmap?.takeIf { !it.isRecycled && it.width > 0 && it.height > 0 }

  private fun lineWidth(): Float {
    val line = availablePx - leadingPx
    return if (line > 0) line.toFloat() else 280f * density
  }

  private fun displayWidth(): Float {
    val bmp = loaded()
    if (!block) return if (bmp == null) inlineSizePx else inlineSizePx * bmp.width / bmp.height
    if (bmp == null) return min(lineWidth(), 160f * density)
    val width = lineWidth()
    return min(width, maxHeightPx * bmp.width / bmp.height)
  }

  private fun displayHeight(width: Float): Float {
    if (!block) return inlineSizePx
    val bmp = loaded() ?: return 40f * density
    return width * bmp.height / bmp.width
  }

  override fun getSize(
    paint: Paint,
    text: CharSequence?,
    start: Int,
    end: Int,
    fm: Paint.FontMetricsInt?,
  ): Int {
    val width = displayWidth()
    if (block && fm != null) {
      val pad = (4f * density).roundToInt()
      fm.ascent = -(displayHeight(width).roundToInt() + pad)
      fm.top = fm.ascent
      fm.descent = pad
      fm.bottom = pad
    }
    // A pixel short of the line, so that rounding never moves the image onto a line of its own.
    return (width.roundToInt() - if (block) 1 else 0).coerceAtLeast(1)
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
    val width = displayWidth()
    val height = displayHeight(width)
    // An icon is centred on its line's text; a block image stands on the baseline.
    val drawTop = if (block) y - height else y + (paint.ascent() + paint.descent() - height) / 2f
    rect.set(x, drawTop, x + width, drawTop + height)
    val bmp = loaded()
    if (bmp != null) {
      canvas.drawBitmap(bmp, null, rect, bitmapPaint)
      return
    }
    val radius = (if (block) 8f else 4f) * density
    canvas.drawRoundRect(rect, radius, radius, bgPaint)
    if (!block) return
    val baseline = rect.centerY() - (textPaint.ascent() + textPaint.descent()) / 2f
    canvas.drawText(alt.take(24), x + 10f * density, baseline, textPaint)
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

/** The blank line between two blocks, as tall as the margins between them; `depth` quotes run through it. */
private class BlockGapSpan(val heightPx: Int, val depth: Int) : LineHeightSpan {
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

/** One run of a document's text. */
internal class MarkdownTextView(context: Context) : TextView(context) {
  private var callbacks: MarkdownCallbacks? = null
  private var boundStyle: MarkdownStyle? = null
  private var blockImages: Array<MarkdownImageSpan> = emptyArray()
  private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
  private var downX = 0f
  private var downY = 0f
  private var activeLinkUrl: String? = null
  private var activeImageUrl: String? = null
  private var activeTask: TaskCheckboxSpan? = null
  // Armed only while a finger rests on a link; a move past the slop, a lift or a cancel disarms it.
  private val linkLongPress = Runnable {
    val url = activeLinkUrl ?: return@Runnable
    activeLinkUrl = null
    callbacks?.onLinkLongClick?.invoke(url, this, downX, downY)
  }

  init {
    textSize = 16f
    includeFontPadding = false
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      breakStrategy = Layout.BREAK_STRATEGY_SIMPLE
    }
  }

  fun bind(segment: TextSegment, style: MarkdownStyle, callbacks: MarkdownCallbacks) {
    clearTarget()
    this.callbacks = callbacks
    if (boundStyle !== style) {
      boundStyle = style
      setTextColor(style.bodyColor)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, style.bodyFontSize)
      setLinkTextColor(style.linkColor)
    }
    blockImages = segment.blockImages
    // A view that already has a width lays the new text out at once, before it is measured again.
    val known = width - paddingLeft - paddingRight
    if (known > 0) for (image in blockImages) image.availablePx = known
    text = segment.text
  }

  /** Lets go of the document before the view waits in the pool. */
  fun unbind() {
    clearTarget()
    callbacks = null
    blockImages = emptyArray()
    text = ""
  }

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    if (blockImages.isNotEmpty()) {
      val offered =
        if (MeasureSpec.getMode(widthMeasureSpec) == MeasureSpec.UNSPECIFIED) 0 else MeasureSpec.getSize(widthMeasureSpec)
      for (image in blockImages) image.availablePx = offered
    }
    super.onMeasure(widthMeasureSpec, heightMeasureSpec)
  }

  override fun onDetachedFromWindow() {
    clearTarget()
    super.onDetachedFromWindow()
  }

  override fun onTouchEvent(event: MotionEvent): Boolean {
    // `Spanned`, not `Spannable`: a TextView keeps the text it is given as a read-only SpannedString,
    // so asking for the mutable kind found nothing and no link or image was ever pressed.
    val spanned = text as? Spanned ?: return false
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        downX = event.x
        downY = event.y
        activeLinkUrl = null
        activeImageUrl = null
        activeTask = null
        findTargetAt(spanned, event.x, event.y)
        removeCallbacks(linkLongPress)
        if (activeLinkUrl != null) {
          postDelayed(linkLongPress, ViewConfiguration.getLongPressTimeout().toLong())
        }
        return hasTarget()
      }
      MotionEvent.ACTION_MOVE -> {
        if (hasTarget() && (abs(event.x - downX) > touchSlop || abs(event.y - downY) > touchSlop)) {
          clearTarget()
        }
        return hasTarget()
      }
      MotionEvent.ACTION_UP -> {
        removeCallbacks(linkLongPress)
        val link = activeLinkUrl
        val img = activeImageUrl
        val task = activeTask
        clearTarget()
        if (task != null) {
          callbacks?.onTaskClick?.invoke(task.index, task.checked, task.source)
          return true
        }
        if (img != null) {
          callbacks?.onImageClick?.invoke(img)
          return true
        }
        if (link != null) {
          callbacks?.onLinkClick?.invoke(link)
          return true
        }
        return false
      }
      MotionEvent.ACTION_CANCEL -> {
        clearTarget()
        return false
      }
    }
    return false
  }

  private fun hasTarget(): Boolean = activeLinkUrl != null || activeImageUrl != null || activeTask != null

  private fun clearTarget() {
    removeCallbacks(linkLongPress)
    activeLinkUrl = null
    activeImageUrl = null
    activeTask = null
  }

  /** Sets the link, image or task checkbox under the point as the touch's target. */
  private fun findTargetAt(spanned: Spanned, x: Float, y: Float) {
    val layout = layout ?: return
    val tx = (x - totalPaddingLeft + scrollX).toInt()
    val ty = (y - totalPaddingTop + scrollY).toInt()
    if (ty < 0 || ty > layout.height) return
    val line = layout.getLineForVertical(ty)
    if (tx < layout.getLineLeft(line) || tx > layout.getLineRight(line)) return
    val offset = layout.getOffsetForHorizontal(line, tx.toFloat())
    if (callbacks?.onTaskClick != null) {
      // The checkbox is the first thing on its line, so a touch on it lands on or just after it.
      val lineStart = layout.getLineStart(line)
      val box = spanned.getSpans(lineStart, lineStart + 1, TaskCheckboxSpan::class.java).firstOrNull()
      if (box != null && offset <= spanned.getSpanEnd(box)) {
        activeTask = box
        return
      }
    }
    val img = spanned.getSpans(offset, offset, MarkdownImageSpan::class.java).firstOrNull()
      ?: if (offset > 0) spanned.getSpans(offset - 1, offset, MarkdownImageSpan::class.java).firstOrNull() else null
    if (img != null) {
      activeImageUrl = img.url
      return
    }
    activeLinkUrl = linkAt(layout, tx, ty)
  }
}
