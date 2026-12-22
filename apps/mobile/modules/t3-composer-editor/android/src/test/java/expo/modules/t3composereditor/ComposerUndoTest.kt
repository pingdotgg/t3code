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
  private val history = editor.undoHistory.apply {
    onReplayImages = { step, undo -> replayed += if (undo) "-$step" else "+$step" }
    applyImageSteps(1, 0)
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
  fun imageChangesUndoInOrderWithTypingAndOutliveReplacedText() {
    val keyboard = requireNotNull(editor.onCreateInputConnection(EditorInfo()))
    // A keyboard rewrites its composing word for every letter.
    listOf("o", "on", "one").forEach { keyboard.setComposingText(it, 1) }
    history.applyImageSteps(1, 1)
    listOf("onet", "onetw", "onetwo").forEach { keyboard.setComposingText(it, 1) }
    history.applyImageSteps(1, 2)

    assertEquals(listOf("onetwo -2", "one", "one -1", "", ""), List(5) { undo() })
    assertEquals(listOf("one", "one +1", "onetwo", "onetwo +2", "onetwo"), List(5) { redo() })

    keyboard.finishComposingText()
    editor.text.delete(5, 6)
    editor.text.delete(4, 5)
    assertEquals(listOf("onetwo", "onetwo -2"), List(2) { undo() })
    history.replaceText { editor.setText("chip") }
    assertEquals("chip +2", redo())
    assertEquals(listOf("chip -2", "chip -1", "chip"), List(3) { undo() })

    editor.append("!")
    assertEquals("chip!", redo())
    history.applyImageSteps(2, 0)
    assertEquals(listOf("chip", "chip"), List(2) { undo() })
  }
}
