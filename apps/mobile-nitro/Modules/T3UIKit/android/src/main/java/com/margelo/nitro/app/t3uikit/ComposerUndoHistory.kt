package com.margelo.nitro.app.t3uikit

import android.text.Editable
import android.text.TextWatcher
import android.view.KeyEvent
import android.view.inputmethod.BaseInputConnection
import android.widget.EditText

/** EditText's own undo cannot hold image changes in order with the text, so this keeps both. */
internal class ComposerUndoHistory(private val editor: EditText) : TextWatcher {
  /** Asks JS, which holds the images, to undo or redo the change with this id. */
  var onReplayImages: ((Int, Boolean) -> Unit)? = null

  /** An edit after an undo ended the image changes that redo could reach. */
  var onImageRedoEnd: (() -> Unit)? = null

  private sealed interface Step

  /** Grows in place while typing continues, so a long run costs no more per letter. */
  private class TextStep(var start: Int, removed: CharSequence, inserted: CharSequence) : Step {
    /** What backspace removed in front of the first deletion, last character first. */
    private val removedInFront = StringBuilder()
    private val removedBehind = StringBuilder(removed)
    private val insertedText = StringBuilder(inserted)
    val removed get() = removedInFront.reversed().toString() + removedBehind
    val inserted get() = insertedText.toString()

    /** Joins typing to the typing before it, and a deletion to the deletion beside it. */
    fun absorb(at: Int, removed: String, inserted: String): Boolean {
      val typesOn =
        removed.isEmpty() && insertedText.isNotEmpty() && at == start + insertedText.length
      val deletesOn =
        inserted.isEmpty() && insertedText.isEmpty() && start in at..at + removed.length
      if (typesOn) insertedText.append(inserted)
      if (deletesOn) {
        for (index in start - at - 1 downTo 0) removedInFront.append(removed[index])
        removedBehind.append(removed, start - at, removed.length)
        start = at
      }
      return typesOn || deletesOn
    }
  }

  /** `text` is the chip that came or went with the image. */
  private class ImageStep(val id: Int, var text: TextStep? = null) : Step

  private val past = ArrayDeque<Step>()

  /** The next redo is last. */
  private val future = ArrayDeque<Step>()
  private var draft: String? = null
  private var latestImageStep = 0
  private var imageText: TextStep? = null
  private var removed = ""
  private var ignoresEdits = false

  // An undone step must not absorb what is typed after it.
  private var canMerge = false

  fun isOneNewImageStep(draft: String, past: List<Int>): Boolean =
    draft == this.draft && past.count { it > latestImageStep } == 1

  fun applyImages(draft: String, past: List<Int>, future: List<Int>) {
    val isEmpty = past.isEmpty() && future.isEmpty()
    if (draft != this.draft || (isEmpty && (this.past + this.future).any { it is ImageStep })) {
      if (this.draft != null) {
        this.past.clear()
        this.future.clear()
      }
      this.draft = draft
      past.mapTo(this.past) { ImageStep(it) }
      future.mapTo(this.future) { ImageStep(it) }
      latestImageStep = maxOf(latestImageStep, (past + future).maxOrNull() ?: 0)
      canMerge = false
    }
    for (id in past.filter { it > latestImageStep }) {
      latestImageStep = id
      this.future.clear()
      add(ImageStep(id, imageText))
      imageText = null
    }
  }

  /**
   * Replaces the text outside undo. With `joinsImage` the edit is the chip of the image step that
   * follows; otherwise it leaves the earlier text edits nothing to apply to.
   */
  fun replaceText(joinsImage: Boolean = false, replace: () -> Unit) {
    val old = if (joinsImage) editor.text.toString() else ""
    ignoresEdits = true
    replace()
    ignoresEdits = false
    if (joinsImage) {
      val new = editor.text.toString()
      val prefix = old.commonPrefixWith(new).length
      val suffix = old.substring(prefix).commonSuffixWith(new.substring(prefix)).length
      imageText =
        TextStep(
          prefix,
          old.substring(prefix, old.length - suffix),
          new.substring(prefix, new.length - suffix),
        )
    } else {
      for (steps in listOf(past, future)) {
        steps.removeAll { it is TextStep }
        steps.forEach { (it as ImageStep).text = null }
      }
    }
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
      is TextStep -> applyText(step, undo)
      is ImageStep -> {
        onReplayImages?.invoke(step.id, undo)
        step.text?.let { applyText(it, undo) }
      }
    }
    return true
  }

  private fun applyText(step: TextStep, undo: Boolean) {
    val old = if (undo) step.inserted else step.removed
    val new = if (undo) step.removed else step.inserted
    val text = editor.editableText
    // The keyboard would otherwise replace its composing word over the restored text.
    BaseInputConnection.removeComposingSpans(text)
    ignoresEdits = true
    text.replace(step.start, step.start + old.length, new)
    ignoresEdits = false
    editor.setSelection((step.start + new.length).coerceAtMost(editor.length()))
  }

  private fun add(step: Step) {
    past.addLast(step)
    if (past.size > MAX_STEPS) past.removeFirst()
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
    val gone = removed.substring(prefix)
    val typed = inserted.substring(prefix)
    if (gone.isNotEmpty() || typed.isNotEmpty()) recordText(start + prefix, gone, typed)
  }

  private fun recordText(start: Int, gone: String, typed: String) {
    if (future.isNotEmpty()) {
      val hadImages = future.any { it is ImageStep }
      future.clear()
      if (hadImages) onImageRedoEnd?.invoke()
    }
    val last = past.lastOrNull() as? TextStep
    val joined = canMerge && last != null && last.absorb(start, gone, typed)
    if (!joined) add(TextStep(start, gone, typed))
  }

  override fun afterTextChanged(text: Editable) = Unit

  private companion object {
    const val MAX_STEPS = 100
  }
}
