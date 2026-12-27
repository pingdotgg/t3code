package expo.modules.t3composereditor

import android.text.Layout
import android.view.View
import android.view.ViewGroup
import com.facebook.react.bridge.BridgeReactContext
import com.facebook.react.bridge.CatalystInstance
import expo.modules.core.ModuleRegistry
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.ModulesProvider
import expo.modules.kotlin.modules.Module
import java.lang.ref.WeakReference
import java.lang.reflect.Proxy
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertSame
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import kotlin.math.floor

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], manifest = Config.NONE)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ComposerContentWidthTest {
  private val editor = SelectionAwareEditText(RuntimeEnvironment.getApplication()).apply {
    layoutParams = ViewGroup.LayoutParams(
      ViewGroup.LayoutParams.MATCH_PARENT,
      ViewGroup.LayoutParams.WRAP_CONTENT,
    )
    textSize = 16f
    setPadding(0, 0, 0, 0)
  }

  private fun layoutAt(width: Int): Layout {
    editor.measure(
      View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
      View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED),
    )
    editor.layout(0, 0, width, editor.measuredHeight)
    return editor.layout
  }

  @Test
  fun mixedHebrewParagraphUsesTheDraftDirectionWithoutReplacingTheText() {
    val context = RuntimeEnvironment.getApplication()
    val catalyst = Proxy.newProxyInstance(
      CatalystInstance::class.java.classLoader,
      arrayOf(CatalystInstance::class.java),
    ) { _, _, _ -> null } as CatalystInstance
    val reactContext = object : BridgeReactContext(context) {
      override fun getCatalystInstance() = catalyst
    }
    val appContext = AppContext(
      object : ModulesProvider {
        override fun getModulesMap() = emptyMap<Class<out Module>, String?>()
      },
      ModuleRegistry(emptyList(), emptyList()),
      WeakReference(reactContext),
    )
    val composer = T3ComposerEditorView(reactContext, appContext)
    val input = composer.getChildAt(0) as SelectionAwareEditText
    val english = "This is an English paragraph.\n"
    val value = english + "Review בבקשה את כל השינויים לפני שנמשיך."
    input.setText(value)
    input.setSelection(value.length)
    val editable = input.text
    composer.measure(
      View.MeasureSpec.makeMeasureSpec(700, View.MeasureSpec.EXACTLY),
      View.MeasureSpec.makeMeasureSpec(300, View.MeasureSpec.EXACTLY),
    )
    composer.layout(0, 0, 700, 300)

    val directions = JSONArray()
      .put(JSONObject().put("start", 0).put("end", english.length).put("direction", "ltr"))
      .put(
        JSONObject()
          .put("start", english.length)
          .put("end", value.length)
          .put("direction", "rtl"),
      )
    val document = JSONObject()
      .put("value", value)
      .put("mostRecentEventCount", Int.MAX_VALUE)
      .put("paragraphDirections", directions)
    composer.setControlledDocumentJson(document.toString())

    assertEquals(Layout.DIR_LEFT_TO_RIGHT, input.layout.getParagraphDirection(0))
    assertEquals(Layout.DIR_RIGHT_TO_LEFT, input.layout.getParagraphDirection(1))
    assertEquals(value.length, input.selectionStart)
    assertSame(editable, input.text)

    input.text.insert(input.selectionStart, "א")
    assertEquals(Layout.DIR_RIGHT_TO_LEFT, input.layout.getParagraphDirection(1))
    assertEquals(value.length + 1, input.selectionStart)
    directions.getJSONObject(1).put("end", input.length())
    document.put("value", input.text.toString()).put("isNativeEcho", true)
    composer.setControlledDocumentJson(document.toString())
    assertEquals(Layout.DIR_RIGHT_TO_LEFT, input.layout.getParagraphDirection(1))
    assertEquals(value + "א", input.text.toString())
  }

  @Test
  fun repeatedNeutralLinesAndTrailingCaretFollowTheirOwnParagraphs() {
    editor.installParagraphLayout()
    val parts = listOf("שלום\n", "123\n", "English\u2029", "123\n", "שלום\n", "")
    val directions = listOf("rtl", "rtl", "ltr", "ltr", "rtl", "rtl")
    val draft = parts.joinToString("")
    editor.setText(draft)
    val ranges = JSONArray()
    var start = 0
    parts.forEachIndexed { index, part ->
      val end = start + part.length
      ranges.put(
        JSONObject().put("start", start).put("end", end).put("direction", directions[index])
      )
      start = end
    }
    editor.setParagraphDirections(ranges)
    val layout = layoutAt(900)
    assertEquals(parts.size, layout.lineCount)
    directions.forEachIndexed { index, direction ->
      val expected = if (direction == "rtl") Layout.DIR_RIGHT_TO_LEFT else Layout.DIR_LEFT_TO_RIGHT
      assertEquals(expected, layout.getParagraphDirection(index))
    }
    assertEquals(draft, editor.text.toString())
  }

  // JS keeps the compact row when the reported width is at most the compact slot's.
  @Test
  fun reportedWidthStillFitsOnOneLine() {
    editor.setText("I know t3 code exposes a websocket")
    val wide = layoutAt(10_000)
    val natural = wide.getLineMax(0)
    assertNotEquals("the draft needs a fractional width", floor(natural), natural)

    val reported = singleLineContentWidth(wide)
    assertEquals(1, layoutAt(reported).lineCount)
  }
}
