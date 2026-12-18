package expo.modules.t3composereditor

import android.view.inputmethod.EditorInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
  private fun update(
    mostRecentEventCount: Int,
    resetGeneration: Int,
    currentText: String = "",
    isNativeEcho: Boolean = false
  ) = ControlledDocumentUpdate(
    mostRecentEventCount = mostRecentEventCount,
    incomingResetGeneration = resetGeneration,
    incomingDictationId = 0,
    isNativeEcho = isNativeEcho,
    currentText = currentText,
    nextValue = "",
  )

  @Test
  fun sendClearWinsOverKeyboardEditsJsHasNotAcknowledged() {
    val gate = ComposerRevisionGate()
    gate.nextEventCount()
    gate.nextPasteEventCount()

    assertNull(gate.acceptControlledDocument(update(1, 0, currentText = "Hello voice.")))
    assertEquals(
      true,
      gate.acceptControlledDocument(
        update(1, 1, currentText = "Hello voice.", isNativeEcho = true),
      ),
    )
    assertEquals(1, gate.nativeEventCount)
    assertEquals(0, gate.lastPasteEventCount)
    assertEquals(false, gate.acceptControlledDocument(update(1, 1)))
  }

  @Test
  fun lateCommitFromTheOldKeyboardConnectionCannotRefillTheClearedDraft() {
    val editor = SelectionAwareEditText(RuntimeEnvironment.getApplication())
    val oldConnection = requireNotNull(editor.onCreateInputConnection(EditorInfo()))
    assertTrue(oldConnection.commitText("Sent draft", 1))
    editor.setText("")
    editor.invalidateInputConnection()

    assertFalse(oldConnection.commitText("Sent draft.", 1))
    assertFalse(oldConnection.setComposingText("Sent draft", 1))
    assertEquals("", editor.text.toString())

    val newConnection = requireNotNull(editor.onCreateInputConnection(EditorInfo()))
    assertTrue(newConnection.commitText("Fresh message", 1))
    assertEquals("Fresh message", editor.text.toString())
  }
}
