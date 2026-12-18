package expo.modules.t3composereditor

import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], manifest = Config.NONE)
class ComposerResetTest {
  private val context = RuntimeEnvironment.getApplication()
  private val editor = SelectionAwareEditText(context)

  @Test
  fun parentResetOverridesNewerNativeEventCountAndClearsPendingPaste() {
    val gate = ComposerRevisionGate()
    assertNotNull(
      gate.acceptControlledDocument(
        ControlledDocumentUpdate(
          mostRecentEventCount = 0,
          incomingResetGeneration = 0,
          incomingDictationId = 0,
          isNativeEcho = false,
          currentText = "",
          nextValue = "",
        ),
      ),
    )

    assertEquals(1, gate.nextEventCount())
    assertEquals(2, gate.nextPasteEventCount())
    assertEquals(2, gate.lastPasteEventCount)

    // Stale non-reset update lags behind nativeEventCount and is ignored.
    assertNull(
      gate.acceptControlledDocument(
        ControlledDocumentUpdate(
          mostRecentEventCount = 1,
          incomingResetGeneration = 0,
          incomingDictationId = 0,
          isNativeEcho = false,
          currentText = "Hello voice.",
          nextValue = "",
        ),
      ),
    )

    // Parent reset with a higher resetGeneration overrides native edits and restarts revisions.
    val decision = requireNotNull(
      gate.acceptControlledDocument(
        ControlledDocumentUpdate(
          mostRecentEventCount = 1,
          incomingResetGeneration = 1,
          incomingDictationId = 0,
          isNativeEcho = true,
          currentText = "Hello voice.",
          nextValue = "",
        ),
      ),
    )
    assertTrue(decision.isReset)
    assertTrue(decision.endComposition)
    assertEquals(1, gate.resetGeneration)
    assertEquals(1, gate.nativeEventCount)
    assertEquals(0, gate.lastPasteEventCount)

    // Subsequent unrelated re-render with the same resetGeneration does not re-trigger reset.
    val followUp = requireNotNull(
      gate.acceptControlledDocument(
        ControlledDocumentUpdate(
          mostRecentEventCount = 1,
          incomingResetGeneration = 1,
          incomingDictationId = 0,
          isNativeEcho = false,
          currentText = "",
          nextValue = "",
        ),
      ),
    )
    assertFalse(followUp.isReset)
    assertFalse(followUp.endComposition)
  }

  @Test
  fun staleInputConnectionDropsLateImeDictationCommitsAfterReset() {
    val oldConnection = requireNotNull(editor.onCreateInputConnection(EditorInfo()))
    assertTrue(oldConnection.setComposingText("Dictated sentence", 1))
    assertEquals("Dictated sentence", editor.text.toString())
    assertTrue(BaseInputConnection.getComposingSpanStart(editor.editableText) >= 0)

    // Simulate send clear + IME restart creating a new InputConnection.
    BaseInputConnection.removeComposingSpans(editor.editableText)
    editor.setText("")
    val newConnection = requireNotNull(editor.onCreateInputConnection(EditorInfo()))

    // Late Binder IPC arriving on the old InputConnection cannot refill the cleared draft.
    assertFalse(oldConnection.commitText("Dictated sentence.", 1))
    assertFalse(oldConnection.commitText("Dictated sentence.", 1, null))
    assertFalse(oldConnection.setComposingText("Dictated sentence", 1))
    assertFalse(oldConnection.finishComposingText())
    assertFalse(oldConnection.deleteSurroundingText(1, 0))
    assertEquals("", editor.text.toString())

    // Fresh input on the new InputConnection works normally.
    assertTrue(newConnection.commitText("Fresh message", 1))
    assertEquals("Fresh message", editor.text.toString())
  }

  @Test
  fun invalidateInputConnectionDropsLateImeCommitWhenUnfocused() {
    val oldConnection = requireNotNull(editor.onCreateInputConnection(EditorInfo()))
    assertTrue(oldConnection.commitText("Sent draft", 1))
    editor.setText("")
    editor.invalidateInputConnection()

    assertFalse(oldConnection.commitText("Sent draft.", 1))
    assertFalse(oldConnection.setComposingText("Sent draft", 1))
    assertEquals("", editor.text.toString())
  }
}
