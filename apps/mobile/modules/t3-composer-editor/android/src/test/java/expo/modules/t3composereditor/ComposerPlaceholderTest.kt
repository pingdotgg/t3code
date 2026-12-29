package expo.modules.t3composereditor

import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], manifest = Config.NONE)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ComposerPlaceholderTest {
  private val placeholder = "Ask the repo agent, or run a command…"
  private val editor = SelectionAwareEditText(RuntimeEnvironment.getApplication()).apply {
    layoutParams = ViewGroup.LayoutParams(
      ViewGroup.LayoutParams.MATCH_PARENT,
      ViewGroup.LayoutParams.MATCH_PARENT,
    )
    textSize = 16f
    placeholder = this@ComposerPlaceholderTest.placeholder
  }

  private fun measureAt(width: Int) {
    editor.measure(
      View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
      View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED),
    )
    editor.layout(0, 0, width, editor.measuredHeight)
  }

  @Test
  fun narrowEditorCutsThePlaceholderToOneLine() {
    val fullWidth = editor.paint.measureText(placeholder)
    val width = (fullWidth / 2).toInt()
    measureAt(width)

    val hint = editor.hint.toString()
    assertTrue(hint, hint.endsWith("…") && hint.length < placeholder.length)
    assertTrue(hint, editor.paint.measureText(hint) <= width)
  }

  @Test
  fun wideEditorKeepsTheWholePlaceholder() {
    measureAt(editor.paint.measureText(placeholder).toInt() + 20)
    assertEquals(placeholder, editor.hint.toString())
  }

  @Test
  fun hintedPlaceholderWrapsWhole() {
    editor.placeholderHint = "Space to use"
    measureAt((editor.paint.measureText(placeholder) / 2).toInt())

    assertEquals("$placeholder\u2002Space to use", editor.hint.toString())
    assertTrue(editor.wrappedHintLayout()!!.lineCount > 1)
  }

  @Test
  fun placeholderRecoversWhenTheEditorWidens() {
    measureAt((editor.paint.measureText(placeholder) / 2).toInt())
    measureAt(editor.paint.measureText(placeholder).toInt() + 20)
    assertEquals(placeholder, editor.hint.toString())
  }

  @Test
  fun spaceAcceptsTheHintedPlaceholderInOneChangeWithTheCaretAtItsEnd() {
    val events = mutableListOf<String>()
    val tracker = trackEvents(events)
    editor.placeholderHint = "Space to use"
    val connection = requireNotNull(editor.onCreateInputConnection(EditorInfo()))
    val end = placeholder.length
    val spaceDown = KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_SPACE)

    val paths = mapOf<String, () -> Unit>(
      "commitText" to { connection.commitText(" ", 1) },
      "commitText ideographic" to { connection.commitText("\u3000", 1) },
      "commitText with attribute" to { connection.commitText(" ", 1, null) },
      "setComposingText" to { connection.setComposingText(" ", 1) },
      "setComposingText with attribute" to { connection.setComposingText(" ", 1, null) },
      "replaceText" to { connection.replaceText(0, 0, " ", 1, null) },
      "hardware key" to { editor.onKeyDown(KeyEvent.KEYCODE_SPACE, spaceDown) },
      "direct edit" to { editor.editableText.replace(0, 0, " ") },
    )
    for ((path, typeSpace) in paths) {
      tracker.runApplying { editor.setText("") }
      events.clear()
      typeSpace()
      assertEquals(path, listOf("change $placeholder $end-$end"), events)
      assertEquals(path, end, editor.selectionStart)
    }

    editor.setSelection(3)
    assertEquals("select 3-3", events.last())
  }

  @Test
  fun spaceStaysLiteralWithoutAnOfferOrOverADraft() {
    val events = mutableListOf<String>()
    val tracker = trackEvents(events)
    val connection = requireNotNull(editor.onCreateInputConnection(EditorInfo()))

    connection.commitText(" ", 1)
    assertEquals(" ", editor.text.toString())

    editor.placeholderHint = "Space to use"
    tracker.runApplying {
      editor.setText("hi")
      editor.setSelection(0, 2)
    }
    connection.commitText(" ", 1)
    assertEquals(" ", editor.text.toString())
  }

  private fun trackEvents(events: MutableList<String>) = ComposerEditTracker(
    editor = editor,
    onTextChange = { value, start, end -> events += "change $value $start-$end" },
    onSelectionMove = { start, end -> events += "select $start-$end" },
    updateImeSelection = { _, _ -> },
  ).also { it.attach() }
}
