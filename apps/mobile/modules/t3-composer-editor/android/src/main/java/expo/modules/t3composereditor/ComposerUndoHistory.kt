package expo.modules.t3composereditor

import android.text.Editable
import android.text.TextWatcher
import android.view.KeyEvent
import android.view.inputmethod.BaseInputConnection
import android.widget.EditText

/** EditText's own undo cannot hold image changes in order with the text, so this keeps both. */
internal class ComposerUndoHistory(private val editor: EditText) : TextWatcher {
  /** Asks JS, which holds the images, to undo or redo the change with this id. */
  var onReplayImages: ((Int, Boolean) -> Unit)? = null

  private sealed interface Step

  private class TextStep(val start: Int, val removed: String, val inserted: String) : Step

  private class ImageStep(val id: Int) : Step

  private val past = ArrayDeque<Step>()
  private val future = ArrayDeque<Step>()
  private var historyId: Int? = null
  private var latestImageStep = 0
  private var removed = ""
  private var ignoresEdits = false

  // An undone step must not absorb what is typed after it.
  private var canMerge = false

  fun applyImageSteps(historyId: Int, stepId: Int) {
    if (historyId != this.historyId) {
      past.removeAll { it is ImageStep }
      future.removeAll { it is ImageStep }
      this.historyId = historyId
      latestImageStep = stepId
    }
    while (latestImageStep < stepId) {
      latestImageStep += 1
      add(ImageStep(latestImageStep))
    }
  }

  /** Replaces the text outside undo, which leaves the earlier text edits nothing to apply to. */
  fun replaceText(replace: () -> Unit) {
    ignoresEdits = true
    replace()
    ignoresEdits = false
    past.removeAll { it is TextStep }
    future.removeAll { it is TextStep }
  }

  fun undo(): Boolean = move(past, future, undo = true)

  fun redo(): Boolean = move(future, past, undo = false)

  fun onKeyShortcut(keyCode: Int, event: KeyEvent): Boolean = when {
    keyCode != KeyEvent.KEYCODE_Z || !event.isCtrlPressed || !editor.isEnabled -> false
    event.isShiftPressed -> redo()
    else -> undo()
  }

  private fun move(from: ArrayDeque<Step>, to: ArrayDeque<Step>, undo: Boolean): Boolean {
    val step = from.removeLastOrNull() ?: return false
    to.addLast(step)
    canMerge = false
    when (step) {
      is ImageStep -> onReplayImages?.invoke(step.id, undo)
      is TextStep -> {
        val (old, new) = if (undo) step.inserted to step.removed else step.removed to step.inserted
        val text = editor.editableText
        // The keyboard would otherwise replace its composing word over the restored text.
        BaseInputConnection.removeComposingSpans(text)
        ignoresEdits = true
        text.replace(step.start, step.start + old.length, new)
        ignoresEdits = false
        editor.setSelection((step.start + new.length).coerceAtMost(editor.length()))
      }
    }
    return true
  }

  private fun add(step: Step) {
    past.addLast(step)
    if (past.size > MAX_STEPS) past.removeFirst()
    future.clear()
    canMerge = step is TextStep
  }

  override fun beforeTextChanged(text: CharSequence, start: Int, count: Int, after: Int) {
    if (!ignoresEdits) removed = text.substring(start, start + count)
  }

  override fun onTextChanged(text: CharSequence, start: Int, before: Int, count: Int) {
    if (ignoresEdits) return
    val inserted = text.substring(start, start + count)
    // A keyboard rewrites its whole composing word for each letter; keep only what changed.
    val prefix = removed.commonPrefixWith(inserted).length
    val step =
      TextStep(start + prefix, removed.substring(prefix), inserted.substring(prefix))
    if (step.removed.isEmpty() && step.inserted.isEmpty()) return
    val merged = (past.lastOrNull() as? TextStep)?.takeIf { canMerge }?.let { merge(it, step) }
    if (merged != null) past.removeLast()
    add(merged ?: step)
  }

  override fun afterTextChanged(text: Editable) = Unit

  /** Joins typing to the typing before it, and a deletion to the deletion beside it. */
  private fun merge(last: TextStep, next: TextStep): TextStep? = when {
    next.removed.isEmpty() && next.start == last.start + last.inserted.length &&
      last.inserted.isNotEmpty() ->
      TextStep(last.start, last.removed, last.inserted + next.inserted)
    last.inserted.isEmpty() && next.inserted.isEmpty() &&
      last.start in next.start..next.start + next.removed.length -> {
      val split = last.start - next.start
      TextStep(
        next.start,
        next.removed.substring(0, split) + last.removed + next.removed.substring(split),
        "",
      )
    }
    else -> null
  }

  private companion object {
    const val MAX_STEPS = 100
  }
}
