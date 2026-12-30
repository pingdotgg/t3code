package expo.modules.t3composereditor

import android.text.InputType
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36], manifest = Config.NONE)
class ComposerListReturnTest {
  private val editor = SelectionAwareEditText(RuntimeEnvironment.getApplication()).apply {
    inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE
  }

  private fun draft(text: String) {
    val caret = text.indexOf('|')
    editor.setText(text.replace("|", ""))
    editor.setSelection(caret)
  }

  @Test
  fun continuingAListEditsTheDraftSoUndoStillWorks() {
    draft("1. one\n|\n2. two")

    assertTrue(editor.applyListReturn("1. one\n2. \n3. two"))
    assertEquals("1. one\n2. \n3. two", editor.text.toString())

    editor.onTextContextMenuItem(android.R.id.undo)
    assertEquals("1. one\n\n2. two", editor.text.toString())
  }

  @Test
  fun leavingAListRemovesTheEmptyItem() {
    draft("- one\n- \n|")

    assertTrue(editor.applyListReturn("- one\n"))
    assertEquals("- one\n", editor.text.toString())
  }

  @Test
  fun liftingAnEmptyNestedItemKeepsUndo() {
    draft("1. one\n   1. \n|\n2. two")

    assertTrue(editor.applyListReturn("1. one\n2. \n3. two"))
    assertEquals("1. one\n2. \n3. two", editor.text.toString())

    editor.onTextContextMenuItem(android.R.id.undo)
    assertEquals("1. one\n   1. \n\n2. two", editor.text.toString())
  }

  @Test
  fun otherReplacementsStillResetTheDraft() {
    draft("- one\n|")

    assertFalse(editor.applyListReturn(""))
    assertFalse(editor.applyListReturn("another draft"))

    draft("- \n|hello")
    assertFalse(editor.applyListReturn(""))
  }
}
