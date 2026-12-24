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
  fun spaceAcceptsHintedPlaceholderWithCaretAtEndAcrossImePaths() {
    val suggestion = "Run the test suite"
    editor.placeholder = suggestion
    editor.placeholderHint = "Space to use"

    val connection = requireNotNull(editor.onCreateInputConnection(EditorInfo()))
    for (space in listOf(" ", "\u3000")) {
      editor.setText("")
      editor.setSelection(0)
      assertTrue(connection.commitText(space, 1))
      assertEquals(suggestion, editor.text.toString())
      assertEquals(suggestion.length, editor.selectionStart)
      assertEquals(suggestion.length, editor.selectionEnd)
    }

    editor.setText("")
    editor.setSelection(0)
    assertTrue(connection.setComposingText(" ", 1))
    assertEquals(suggestion, editor.text.toString())
    assertEquals(suggestion.length, editor.selectionStart)
    assertEquals(suggestion.length, editor.selectionEnd)

    editor.setText("")
    editor.setSelection(0)
    assertTrue(connection.replaceText(0, 0, " ", 1, null))
    assertEquals(suggestion, editor.text.toString())
    assertEquals(suggestion.length, editor.selectionStart)
    assertEquals(suggestion.length, editor.selectionEnd)

    editor.setText("")
    editor.setSelection(0)
    val spaceDown = KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_SPACE)
    assertTrue(editor.onKeyDown(KeyEvent.KEYCODE_SPACE, spaceDown))
    assertEquals(suggestion, editor.text.toString())
    assertEquals(suggestion.length, editor.selectionStart)
    assertEquals(suggestion.length, editor.selectionEnd)
  }

  @Test
  fun spaceStaysLiteralWithoutHintOrInNonEmptyOrReadOnlyEditor() {
    val suggestion = "Run the test suite"
    editor.placeholder = suggestion
    val connection = requireNotNull(editor.onCreateInputConnection(EditorInfo()))

    // No placeholderHint: regular placeholder must not be accepted.
    editor.setText("")
    editor.setSelection(0)
    assertTrue(connection.commitText(" ", 1))
    assertEquals(" ", editor.text.toString())
    assertEquals(1, editor.selectionStart)

    // Non-empty draft: space appends normally.
    editor.placeholderHint = "Space to use"
    editor.setText("hi")
    editor.setSelection(2)
    assertTrue(connection.commitText(" ", 1))
    assertEquals("hi ", editor.text.toString())
    assertEquals(3, editor.selectionStart)

    // Read-only editor with hint: does not accept the suggestion (T3ComposerEditorView filters the space itself).
    editor.setText("")
    editor.setSelection(0)
    editor.readOnly = true
    assertTrue(connection.commitText(" ", 1))
    assertEquals(" ", editor.text.toString())
  }

  @Test
  fun spaceEditEmitsSingleChangeWithoutDuplicateSelectionAndGuardsFallback() {
    val suggestion = "Run the test suite"
    val textEvents = mutableListOf<Triple<String, Int, Int>>()
    val selectionEvents = mutableListOf<Pair<Int, Int>>()
    val imeSelections = mutableListOf<Pair<Int, Int>>()
    val tracker = ComposerEditTracker(
      editor = editor,
      onTextChange = { value, start, end -> textEvents += Triple(value, start, end) },
      onSelectionMove = { start, end -> selectionEvents += start to end },
      updateImeSelection = { start, end -> imeSelections += start to end },
    )
    tracker.attach()
    editor.placeholder = suggestion
    editor.placeholderHint = "Space to use"

    // 1. IME commitText(" ", 1) emits one change at end and suppresses post-edit duplicate caret.
    val connection = requireNotNull(editor.onCreateInputConnection(EditorInfo()))
    assertTrue(connection.commitText(" ", 1))
    editor.selectionListener?.invoke(suggestion.length, suggestion.length)
    assertEquals(listOf(Triple(suggestion, suggestion.length, suggestion.length)), textEvents)
    assertEquals(emptyList<Pair<Int, Int>>(), selectionEvents)

    // 2. Caret moves emit once; duplicates and controlled selection-only updates stay silent.
    editor.setSelection(3)
    editor.selectionListener?.invoke(3, 3)
    editor.setSelection(suggestion.length)
    editor.selectionListener?.invoke(suggestion.length, suggestion.length)
    tracker.runApplying { editor.setSelection(1) }
    assertEquals(listOf(3 to 3, suggestion.length to suggestion.length), selectionEvents)

    // 3. Direct Editable write bypassing InputConnection uses the afterTextChanged fallback.
    tracker.runApplying {
      editor.setText("")
      editor.setSelection(0)
    }
    textEvents.clear()
    selectionEvents.clear()
    editor.editableText.replace(0, 0, " ")
    assertEquals(suggestion, editor.text.toString())
    assertEquals(suggestion.length, editor.selectionStart)
    assertEquals(listOf(Triple(suggestion, suggestion.length, suggestion.length)), textEvents)
    assertEquals(emptyList<Pair<Int, Int>>(), selectionEvents)
    assertEquals(listOf(suggestion.length to suggestion.length), imeSelections)

    // 4. Replacing non-empty text with " " (select-all + Space) does not trigger the fallback.
    tracker.runApplying {
      editor.setText("hi")
      editor.setSelection(0, 2)
    }
    textEvents.clear()
    assertTrue(connection.commitText(" ", 1))
    assertEquals(" ", editor.text.toString())
    assertEquals(listOf(Triple(" ", 1, 1)), textEvents)
  }
}
