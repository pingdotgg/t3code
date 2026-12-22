package expo.modules.t3composereditor

import android.view.KeyEvent
import android.view.inputmethod.EditorInfo
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], manifest = Config.NONE)
class ComposerUndoTest {
  private val editor = SelectionAwareEditText(RuntimeEnvironment.getApplication())
  private val replayed = mutableListOf<String>()
  private var ended = ""
  private val history = editor.undoHistory.apply {
    onReplayImages = { step, undo -> replayed += if (undo) "-$step" else "+$step" }
    onImageRedoEnd = { ended = "redo ended" }
    applyImages("a", emptyList(), emptyList())
  }

  private fun press(shift: Boolean = false): String {
    replayed.clear()
    val meta = KeyEvent.META_CTRL_ON or if (shift) KeyEvent.META_SHIFT_ON else 0
    val key = KeyEvent(0, 0, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_Z, 0, meta)
    editor.onKeyShortcut(KeyEvent.KEYCODE_Z, key)
    return (listOf(editor.text.toString()) + replayed).joinToString(" ")
  }

  private fun undo() = press()

  private fun redo() = press(shift = true)

  @Test
  fun imageChangesUndoInOrderWithTypingAndChips() {
    val keyboard = requireNotNull(editor.onCreateInputConnection(EditorInfo()))
    // A keyboard rewrites its composing word for every letter.
    listOf("o", "on", "one").forEach { keyboard.setComposingText(it, 1) }
    history.replaceText(joinsImage = true) { editor.setText("one [chip] ") }
    history.applyImages("a", listOf(1), emptyList())
    editor.setSelection(editor.length())
    listOf("t", "tw", "two").forEach { keyboard.setComposingText(it, 1) }
    history.applyImages("a", listOf(1, 2), emptyList())

    val chipped = "one [chip] two"
    assertEquals(listOf("$chipped -2", "one [chip] ", "one -1", "", ""), List(5) { undo() })
    assertEquals(
      listOf("one", "one [chip]  +1", chipped, "$chipped +2", chipped),
      List(5) { redo() }
    )

    keyboard.finishComposingText()
    editor.text.delete(13, 14)
    editor.text.delete(12, 13)
    editor.text.delete(12, 12)
    assertEquals(listOf(chipped, "$chipped -2"), List(2) { undo() })
  }

  @Test
  fun imageStepsComeBackWithTheirDraft() {
    history.applyImages("b", listOf(5), listOf(7, 6))
    assertEquals(listOf(" +6", " +7", ""), List(3) { redo() })
    assertEquals(listOf(" -7", " -6", " -5", ""), List(4) { undo() })
    editor.append("!")
    assertEquals(listOf("!", "redo ended"), listOf(redo(), ended))
    history.applyImages("a", emptyList(), emptyList())
    assertEquals("!", undo())
  }
}
