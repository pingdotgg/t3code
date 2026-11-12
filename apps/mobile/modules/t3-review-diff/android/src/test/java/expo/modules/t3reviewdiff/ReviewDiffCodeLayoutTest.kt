package expo.modules.t3reviewdiff

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Typeface
import android.text.Spanned
import android.text.TextPaint
import android.text.style.BackgroundColorSpan
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], manifest = Config.NONE)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ReviewDiffCodeLayoutTest {
  private val paint = TextPaint().apply {
    color = Color.WHITE
    textSize = 24f
    typeface = Typeface.MONOSPACE
  }

  @Test
  fun unicodeAndTabsFitWithoutSplittingClusters() {
    val fixtures = listOf("漢字表示", "e\u0301", "👨‍👩‍👧‍👦", "مرحبا بالعالم ", "\tvalue ")
    for (fixture in fixtures) {
      val text = fixture.repeat(40)
      for (width in listOf(180, 280, 420)) {
        val layout = requireNotNull(createCodeLines(text, paint, width).nativeLayout)
        assertInkFits(layout, width, fixture)
        assertLinesFit(layout, fixture, width)
      }
    }
  }

  @Test
  fun expandedCommentEllipsisBoundsMeasurementAndKeepsSurrogatePairs() {
    val comment = "\uD83D\uDE00" + "a".repeat(65534)
    val measuringPaint = CountingPaint()
    val result = ellipsizeDiffText(comment, measuringPaint, 4f)
    assertTrue(
      "one comment must not measure progressively shorter prefixes",
      measuringPaint.measuredCharacters <= comment.length * 2L + 3,
    )
    assertEquals("...", result)
    assertEquals("short", ellipsizeDiffText("short", measuringPaint, 5f))
    assertEquals("ab...", ellipsizeDiffText("abcdef", measuringPaint, 5f))
  }

  private class CountingPaint : Paint() {
    var measuredCharacters = 0L

    override fun measureText(text: String): Float {
      measuredCharacters += text.length
      return text.length.toFloat()
    }

    override fun measureText(text: String, start: Int, end: Int): Float {
      measuredCharacters += end - start
      return (end - start).toFloat()
    }

    override fun breakText(
      text: String,
      measureForwards: Boolean,
      maxWidth: Float,
      measuredWidth: FloatArray?
    ): Int {
      measuredCharacters += text.length
      return maxWidth.toInt().coerceIn(0, text.length)
    }
  }

  private fun assertLinesFit(layout: android.text.StaticLayout, fixture: String, width: Int) {
    val text = layout.text
    for (line in 0 until layout.lineCount) {
      if (!fixture.contains('\t')) {
        assertTrue("$fixture line $line at $width", layout.getLineMax(line) <= width + 1)
      }
      val start = layout.getLineStart(line)
      assertTrue(start == 0 || !Character.isLowSurrogate(text[start]))
      if (fixture == "👨‍👩‍👧‍👦" || fixture == "e\u0301") {
        assertEquals(0, start % fixture.length)
      }
    }
  }

  private fun assertInkFits(layout: android.text.StaticLayout, width: Int, fixture: String) {
    val bitmap = Bitmap.createBitmap(width + 40, layout.height, Bitmap.Config.ARGB_8888)
    layout.draw(Canvas(bitmap))
    for (x in width + 1 until bitmap.width) {
      for (y in 0 until bitmap.height) {
        assertEquals("$fixture ink outside width $width", 0, Color.alpha(bitmap.getPixel(x, y)))
      }
    }
    bitmap.recycle()
  }

  @Test
  fun asciiSegmentsCoverTheWholeLineAndFit() {
    val text = "const value = 123; ".repeat(100)
    val lines = createCodeLines(text, paint, 280)
    val pieces = lines.starts.indices.map {
      text.substring(lines.starts[it], lines.end(it, text.length))
    }
    assertEquals(text, pieces.joinToString(""))
    assertTrue(pieces.all { paint.measureText(it) <= 280 })
  }

  @Test
  fun changingCommentHeightReusesCodeButWidthAndContentInvalidateIt() {
    val cache = CodeLayoutCache()
    val row = row("漢字".repeat(100))
    val comment = row.copy(kind = "comment", id = "comment", content = "", commentText = "Before")
    val style = DiffStyle.defaults(1f).copy(wordWrap = true)
    val theme = DiffTheme.fallback("light")
    val first = cache.layout(
      listOf(row, comment),
      emptyMap(),
      paint,
      style,
      theme,
      280
    ).lines(row)
    val second = cache.layout(
      listOf(row, comment.copy(commentText = "After")),
      emptyMap(),
      paint,
      style,
      theme,
      280,
    ).lines(row)
    assertSame(first, second)
    val narrow = cache.layout(listOf(row), emptyMap(), paint, style, theme, 180).lines(row)
    assertNotSame(first, narrow)
    assertTrue(narrow.extraHeight > first.extraHeight)
    val edited = cache.layout(
      listOf(row.copy(content = "短い")),
      emptyMap(),
      paint,
      style,
      theme,
      180
    ).lines(row)
    assertTrue(edited.extraHeight < narrow.extraHeight)
    assertEquals(
      0,
      cache.layout(
        listOf(row),
        emptyMap(),
        paint,
        style.copy(wordWrap = false),
        theme,
        180
      ).rowHeight(row, 0)
    )
  }

  @Test
  fun highlightsUseNativeTextRangesAndSurviveSyntaxArrival() {
    val cache = CodeLayoutCache()
    val row = row("漢字".repeat(30)).copy(wordDiffRanges = listOf(DiffWordDiffRange(3, 21)))
    val style = DiffStyle.defaults(1f).copy(wordWrap = true)
    val theme = DiffTheme.fallback("light")
    val initial = cache.layout(listOf(row), emptyMap(), paint, style, theme, 180).lines(row)
    val tokens = mapOf(row.id to listOf(DiffToken(row.content, 0xff008800.toInt(), 2)))
    val highlighted = cache.layout(listOf(row), tokens, paint, style, theme, 180).lines(row)
    assertNotSame(initial, highlighted)
    val text = requireNotNull(highlighted.nativeLayout).text as Spanned
    val span = text.getSpans(0, text.length, BackgroundColorSpan::class.java).single()
    assertEquals(3, text.getSpanStart(span))
    assertEquals(21, text.getSpanEnd(span))
  }

  @Test
  fun cachedContentWidthMatchesFreshMeasurementAfterUpdatesAndRemoval() {
    val context = RuntimeEnvironment.getApplication()
    val drawing = ReviewDiffCanvasDrawing(context)
    val style = DiffStyle.defaults(1f)

    fun assertFresh(
      rows: List<DiffRow>,
      tokens: Map<String, List<DiffToken>> = emptyMap(),
      currentStyle: DiffStyle = style
    ) {
      assertEquals(
        ReviewDiffCanvasDrawing(context).contentWidth(rows, tokens, currentStyle),
        drawing.contentWidth(rows, tokens, currentStyle),
      )
    }

    val line = row("مرحبا\t漢字 e\u0301 ".repeat(20))
    val rows = listOf(line)
    val tokens = mapOf(
      line.id to listOf(
        DiffToken("مرحبا", Color.RED, 2),
        DiffToken(line.content.drop(5), Color.BLUE, 1),
      ),
    )
    assertFresh(rows)
    assertFresh(rows, tokens)
    assertFresh(rows, tokens)
    assertFresh(
      rows,
      tokens,
      style.copy(
        codeFontSizePx = 24f,
        codeFontWeight = "bold",
        gutterWidthPx = 90f,
        codePaddingPx = 16f,
        changeBarWidthPx = 5f,
      ),
    )

    val hunk = line.copy(kind = "hunk", id = "hunk", text = "@@ context @@ ".repeat(100))
    val hunkRows = listOf(line, hunk)
    assertFresh(hunkRows, tokens)
    assertFresh(hunkRows, tokens, style.copy(hunkFontSizePx = 22f, hunkFontWeight = "bold"))
    val shortHunk = hunk.copy(text = "@@ short @@")
    assertFresh(listOf(line, shortHunk), tokens)
    assertFresh(listOf(shortHunk), tokens)
    assertFresh(rows, tokens, style.copy(wordWrap = true))
    assertFresh(rows, tokens)
    assertFresh(rows)
  }

  @Test
  fun obsoletePreparationStopsBeforeWalkingTheRemainingRows() {
    val cache = CodeLayoutCache()
    val row = row("漢字".repeat(100))
    val style = DiffStyle.defaults(1f).copy(wordWrap = true)
    val theme = DiffTheme.fallback("light")
    val displayed = cache.layout(listOf(row), emptyMap(), paint, style, theme, 280).lines(row)
    val preparation = cache.copyForPreparation()
    var checked = 0
    val cancelled = preparation.layout(
      List(10000) { row.copy(id = "row:$it") },
      emptyMap(),
      paint,
      style,
      theme,
      280,
      isCancelled = { ++checked == 2 },
    )
    assertEquals(2, checked)
    assertEquals(false, cancelled.enabled)
    assertSame(
      displayed,
      cache.layout(listOf(row), emptyMap(), paint, style, theme, 280).lines(row)
    )
  }

  private fun row(content: String) = DiffRow(
    kind = "line", id = "line", fileId = "file", filePath = "test.ts", previousPath = null,
    changeType = "modified", additions = 1, deletions = 0, text = "", content = content,
    change = "add", oldLineNumber = null, newLineNumber = 1, wordDiffRanges = emptyList(),
    commentText = "", commentRangeLabel = "", commentSectionTitle = "",
  )
}
