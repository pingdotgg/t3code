package com.margelo.nitro.app.t3markdown

import android.graphics.Bitmap
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.LeadingMarginSpan
import android.text.style.ReplacementSpan
import android.text.style.TypefaceSpan
import android.view.MotionEvent
import android.view.View
import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], manifest = Config.NONE)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ReplacementLabelTest {
  @Test
  fun longLabelsWrapAndContinuationTapsKeepTheirDestination() {
    for (size in listOf(16f, 24f, 32f)) {
      val label = "InternationalizationConfigurationWithoutWordBreaks.generated.ts"
      val style = MarkdownStyle(bodyFontSize = size)
      val segment = render(label, style)
      val displayed = segment.text as Spanned
      assertEquals("\u2068\u2060\uFFFC\u2060$label\u2069, next.", displayed.toString())
      assertTrue(displayed.getSpans(0, displayed.length, MarkdownPillLinkSpan::class.java).isEmpty())
      val span = displayed.getSpans(0, displayed.length, MarkdownLinkSpan::class.java).single()
      assertEquals(URL, span.url)
      assertEquals(label.length + 5, displayed.getSpanEnd(span))
      var pressed: String? = null
      val callbacks = MarkdownCallbacks().apply { onLinkClick = { pressed = it } }
      val view = MarkdownTextView(RuntimeEnvironment.getApplication())
      view.bind(segment, style, callbacks)
      view.measure(View.MeasureSpec.makeMeasureSpec(200, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED))
      view.layout(0, 0, 200, view.measuredHeight)
      val layout = view.layout
      assertTrue(layout.lineCount > 1)
      assertTrue(layout.getLineEnd(0) > 5)
      for (line in 0 until layout.lineCount) assertTrue(layout.getLineWidth(line) <= 200f)
      val index = layout.getLineStart(1) + 1
      val x = layout.getPrimaryHorizontal(index)
      val y = (layout.getLineTop(1) + layout.getLineBottom(1)) / 2f
      for (action in listOf(MotionEvent.ACTION_DOWN, MotionEvent.ACTION_UP)) {
        val event = MotionEvent.obtain(0, 10, action, x, y, 0)
        assertTrue(view.onTouchEvent(event))
        event.recycle()
      }
      assertEquals(URL, pressed)
      val info = AccessibilityNodeInfo.obtain()
      view.onInitializeAccessibilityNodeInfo(info)
      assertEquals("$label, authored/path.ts, next.", info.text.toString())
      val accessible = info.text as Spanned
      assertTrue(accessible.getSpans(0, accessible.length, android.text.style.ClickableSpan::class.java).isNotEmpty())
      info.recycle()
    }
  }

  @Test
  fun unicodeLabelsAndOrdinaryLinksKeepTheirText() {
    for (label in listOf("🚀e\u0301中".repeat(12), "ملفطويلجداً".repeat(12), "קובץארוך".repeat(12))) {
      val style = MarkdownStyle(bodyFontSize = 24f)
      val segment = render(label, style)
      assertEquals("\u2068\u2060\uFFFC\u2060$label\u2069, next.", segment.text.toString())
      assertEquals("$label, authored/path.ts, next.", accessibleMarkdownLabelText(segment.text).toString())
      val view = MarkdownTextView(RuntimeEnvironment.getApplication())
      view.bind(segment, style, MarkdownCallbacks())
      view.measure(View.MeasureSpec.makeMeasureSpec(200, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED))
      view.layout(0, 0, 200, view.measuredHeight)
      assertTrue(view.layout.lineCount > 1)
      assertEquals(view.layout.getLineForOffset(2), view.layout.getLineForOffset(4))
      val icon = (segment.text as Spanned).getSpans(0, segment.text.length, ReplacementSpan::class.java).single()
      val iconWidth = icon.getSize(view.paint, segment.text, 2, 3, null)
      val plain = SpannableStringBuilder("$label, next.").apply {
        setSpan(TypefaceSpan("sans-serif-medium"), 0, label.length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        setSpan(LeadingMarginSpan.Standard(iconWidth, 0), 0, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
      }
      val control = MarkdownTextView(RuntimeEnvironment.getApplication())
      control.bind(TextSegment(plain, emptyArray()), style, MarkdownCallbacks())
      control.measure(View.MeasureSpec.makeMeasureSpec(200, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED))
      control.layout(0, 0, 200, control.measuredHeight)
      // Android also lets unbroken Arabic shaping slightly overhang ordinary text; labels must not worsen it.
      val nativeWidth = maxOf(200f, (0 until control.layout.lineCount).maxOf { control.layout.getLineWidth(it) })
      for (line in 0 until view.layout.lineCount) assertTrue("${label.take(12)} line $line: ${view.layout.getLineWidth(line)} vs native $nativeWidth", view.layout.getLineWidth(line) <= nativeWidth)
    }
    val ordinary = render(null, MarkdownStyle()).text
    assertEquals("authored/path.ts, next.", ordinary.toString())
    assertSame(ordinary, accessibleMarkdownLabelText(ordinary))
  }

  @Test
  fun equalVisibleLabelsStillRefreshTheirAuthoredSource() {
    val style = MarkdownStyle()
    val links = linksFor("index.ts")
    val before = render("index.ts", style, "old/path.ts", links)
    val after = render("index.ts", style, "new/path.ts", links)
    assertEquals(before.text.toString(), after.text.toString())
    val container = MarkdownContainerView(RuntimeEnvironment.getApplication())
    container.setDocument(RenderedDocument(listOf(before), false), style, keepUnchanged = true)
    val child = container.getChildAt(0) as MarkdownTextView
    container.setDocument(RenderedDocument(listOf(after), false), style, keepUnchanged = true)
    assertSame(child, container.getChildAt(0))
    val info = AccessibilityNodeInfo.obtain()
    child.onInitializeAccessibilityNodeInfo(info)
    assertEquals("index.ts, new/path.ts, next.", info.text.toString())
    info.recycle()
  }

  private fun linksFor(label: String?): DocumentLinks {
    val companion = HybridT3MarkdownView.Companion
    val icons = HybridT3MarkdownView::class.java.getDeclaredField("iconBitmaps").apply { isAccessible = true }
    @Suppress("UNCHECKED_CAST")
    (icons.get(null) as MutableMap<String, Bitmap>)["test-icon.png"] = Bitmap.createBitmap(4, 4, Bitmap.Config.ARGB_8888)
    val entry = JSONObject().put("url", URL).put("icon", "test-icon.png")
    if (label != null) entry.put("label", label)
    val parse = HybridT3MarkdownView.Companion::class.java.getDeclaredMethod("parseLinkVariants", String::class.java).apply { isAccessible = true }
    return parse.invoke(companion, JSONArray().put(entry).toString()) as DocumentLinks
  }

  // Exercise the same document parser used by the view without starting the Nitro JS runtime.
  private fun render(label: String?, style: MarkdownStyle, source: String = "authored/path.ts", links: DocumentLinks = linksFor(label)): TextSegment {
    val companion = HybridT3MarkdownView.Companion
    val render = HybridT3MarkdownView.Companion::class.java.getDeclaredMethod("renderMarkdown", String::class.java, MarkdownStyle::class.java, DocumentLinks::class.java, Float::class.javaPrimitiveType, Boolean::class.javaPrimitiveType, kotlin.jvm.functions.Function0::class.java).apply { isAccessible = true }
    val document = render.invoke(companion, "[$source]($URL), next.", style, links, 1f, false, null) as RenderedDocument
    return document.segments.single() as TextSegment
  }

  private companion object {
    const val URL = "file:///workspace/src/authored/path.ts"
  }
}
