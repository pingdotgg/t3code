package com.margelo.nitro.app.t3markdown

import android.content.Intent
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.text.Layout
import android.text.Spannable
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
import android.text.style.StrikethroughSpan
import android.text.style.StyleSpan
import android.text.style.TypefaceSpan
import android.util.LruCache
import android.util.TypedValue
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.widget.TextView
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.LayoutNode
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import org.json.JSONObject
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.roundToInt

class HybridT3MarkdownView
private constructor(
  private val textView: MarkdownTextView,
  override val nativeState: ViewState,
) : HybridT3MarkdownViewSpec(), NativeView, ViewOperations by nativeState {
  private var dirty = false
  private var onLinkPressListener: Callback<(url: String) -> Unit>? = null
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

  override var blockSlotsJson: String = ""

  override fun setOnLayoutInvalidated(listener: Callback<() -> Unit>?) = Unit

  override fun setOnLinkPress(listener: Callback<(url: String) -> Unit>?) {
    onLinkPressListener = listener
    textView.onLinkClick = { url -> handleLinkPress(url) }
  }

  override fun setOnImagePress(listener: Callback<(url: String) -> Unit>?) = Unit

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
    renderCached(markdown, styleJson, style, density)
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

  private fun applyRenderedMarkdown() {
    val density = textView.resources.displayMetrics.density
    val style = parseStyle(styleJson)
    textView.setTextColor(style.bodyColor)
    textView.setTextSize(TypedValue.COMPLEX_UNIT_SP, style.bodyFontSize)
    textView.setLinkTextColor(style.linkColor)
    val rendered = renderCached(markdown, styleJson, style, density)
    textView.text = rendered
    textView.invalidateMeasureCache()
    nativeState.layoutNode.markDirty()
  }

  init {
    nativeState.bind(this)
    textView.onLinkClick = { url -> handleLinkPress(url) }
  }

  companion object : HybridT3MarkdownViewSpec.Companion {
    private val styleCache = HashMap<String, MarkdownStyle>(16)
    private val renderedCache = LruCache<String, CharSequence>(128)

    override fun constructor(): HybridT3MarkdownView {
      val textView = MarkdownTextView(AndroidHost.context)
      val measure = LayoutNode.Measure { width, widthMode, _, _ ->
        textView.measureForLayout(width, widthMode)
      }
      return HybridT3MarkdownView(textView, ViewState(textView, measure))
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
        )
      } catch (_: Throwable) {
        MarkdownStyle.DEFAULT
      }
      if (styleCache.size >= 16) styleCache.clear()
      styleCache[json] = parsed
      return parsed
    }

    private fun parseCssColor(raw: String?): Int? {
      if (raw.isNullOrBlank()) return null
      val text = raw.trim()
      return try {
        when {
          text.length == 9 && text.startsWith("#") -> {
            // CSS #RRGGBBAA -> Android #AARRGGBB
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
      style: MarkdownStyle,
      density: Float,
    ): CharSequence {
      if (markdown.isEmpty()) return ""
      val key = "${styleJson.hashCode()}:${density.toRawBits()}:$markdown"
      renderedCache.get(key)?.let { return it }
      val built = renderMarkdown(markdown, style, density)
      renderedCache.put(key, built)
      return built
    }

    private val HEADING_RE = Regex("^(#{1,6})\\s+(.+?)\\s*#*$")
    private val HR_RE = Regex("^(\\s*[-*_]\\s*){3,}$")
    private val UL_RE = Regex("^(\\s*)[-*+]\\s+(.*)$")
    private val OL_RE = Regex("^(\\s*)(\\d+)\\.\\s+(.*)$")
    private val TASK_RE = Regex("^\\[([ xX])]\\s+(.*)$")
    private val TABLE_SEP_RE = Regex("^\\|?(\\s*:?-+:?\\s*\\|)+(\\s*:?-+:?\\s*)?\\|?$")

    private val INLINE_RE = Regex(
      "`([^`]+)`" +
        "|\\[([^\\]]+)\\]\\(([^)\\s]+)(?:\\s+\"[^\"]*\")?\\)" +
        "|\\*\\*([^*]+)\\*\\*" +
        "|__([^_]+)__" +
        "|~~([^~]+)~~" +
        "|(?<!\\*)\\*([^*\\n]+)\\*(?!\\*)" +
        "|(?<!_)_([^_\\n]+)_(?!_)" +
        "|(https?://[^\\s<>()]+)"
    )

    private val CODE_TOKEN_RE = Regex(
      "(//[^\\n]*|#[^\\n]*|/\\*[\\s\\S]*?\\*/)" +
        "|(\"([^\"\\\\]|\\\\.)*\"|'([^'\\\\]|\\\\.)*'|`([^`\\\\]|\\\\.)*`)" +
        "|\\b(const|let|var|function|return|if|else|for|while|switch|case|break|continue|import|export|from|default|type|interface|class|extends|implements|new|async|await|try|catch|finally|throw|typeof|instanceof|in|of|as|readonly|private|public|protected|override|fun|val|object|when|true|false|null|undefined|void|def|elif|pass|with|yield|lambda|fn|pub|struct|enum|impl|match|mut|ref|use|mod)\\b" +
        "|\\b(0x[0-9a-fA-F]+|\\d+(?:\\.\\d+)?)\\b" +
        "|\\b([A-Z][A-Za-z0-9_]+)\\b"
    )

    private fun renderMarkdown(raw: String, style: MarkdownStyle, density: Float): SpannableStringBuilder {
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
          val fence = trimmed.substring(0, 3)
          val codeLines = ArrayList<String>()
          i++
          while (i < lines.size && !lines[i].trim().startsWith(fence)) {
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
          applySyntaxHighlight(sb, codeStart, codeBody, style.syntax)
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
          appendInline(sb, content, style, density)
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
            appendInline(sb, body, style, density)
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
            appendInline(sb, cell, style, density)
            sb.setSpan(StyleSpan(Typeface.BOLD), cStart, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
            sb.setSpan(ForegroundColorSpan(style.strongColor), cStart, sb.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
          }
          for (row in rows) {
            sb.append('\n')
            row.forEachIndexed { idx, cell ->
              if (idx > 0) sb.append("  ·  ")
              appendInline(sb, cell, style, density)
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
            appendInline(sb, body, style, density)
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
          appendInline(sb, cur, style, density)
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
      density: Float,
    ) {
      var cursor = 0
      for (match in INLINE_RE.findAll(input)) {
        if (match.range.first > cursor) {
          sb.append(input, cursor, match.range.first)
        }
        val codeText = match.groups[1]?.value
        val linkLabel = match.groups[2]?.value
        val linkUrl = match.groups[3]?.value
        val boldA = match.groups[4]?.value
        val boldB = match.groups[5]?.value
        val strike = match.groups[6]?.value
        val italicA = match.groups[7]?.value
        val italicB = match.groups[8]?.value
        val bareUrl = match.groups[9]?.value

        val start = sb.length
        when {
          codeText != null -> {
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
          linkLabel != null && linkUrl != null -> {
            sb.append(linkLabel)
            val end = sb.length
            sb.setSpan(
              MarkdownLinkSpan(linkUrl, style.linkColor, style.linkUnderline),
              start,
              end,
              Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
            )
          }
          boldA != null || boldB != null -> {
            val inner = boldA ?: boldB!!
            appendInline(sb, inner, style, density)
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
            appendInline(sb, inner, style, density)
            val end = sb.length
            sb.setSpan(StyleSpan(Typeface.ITALIC), start, end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
          }
          bareUrl != null -> {
            val cleaned = bareUrl.trimEnd('.', ',', ';', ':', ')', ']')
            val trailing = bareUrl.substring(cleaned.length)
            sb.append(cleaned)
            sb.setSpan(
              MarkdownLinkSpan(cleaned, style.linkColor, style.linkUnderline),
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
      colors: SyntaxColors,
    ) {
      if (code.length > 8192) return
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
  private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
  private var downX = 0f
  private var downY = 0f
  private var activeLink: MarkdownLinkSpan? = null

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
    val spanned = text as? Spannable ?: return false
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        downX = event.x
        downY = event.y
        activeLink = findLinkAt(spanned, event.x, event.y)
        return activeLink != null
      }
      MotionEvent.ACTION_MOVE -> {
        if (activeLink != null && (abs(event.x - downX) > touchSlop || abs(event.y - downY) > touchSlop)) {
          activeLink = null
        }
        return activeLink != null
      }
      MotionEvent.ACTION_UP -> {
        val link = activeLink
        activeLink = null
        if (link != null) {
          onLinkClick?.invoke(link.url)
          return true
        }
        return false
      }
      MotionEvent.ACTION_CANCEL -> {
        activeLink = null
        return false
      }
    }
    return false
  }

  private fun findLinkAt(spanned: Spannable, x: Float, y: Float): MarkdownLinkSpan? {
    val layout = layout ?: return null
    val tx = (x - totalPaddingLeft + scrollX).toInt()
    val ty = (y - totalPaddingTop + scrollY).toInt()
    if (ty < 0 || ty > layout.height) return null
    val line = layout.getLineForVertical(ty)
    if (tx < layout.getLineLeft(line) || tx > layout.getLineRight(line)) return null
    val offset = layout.getOffsetForHorizontal(line, tx.toFloat())
    val links = spanned.getSpans(offset, offset, MarkdownLinkSpan::class.java)
    return links.firstOrNull()
  }
}
