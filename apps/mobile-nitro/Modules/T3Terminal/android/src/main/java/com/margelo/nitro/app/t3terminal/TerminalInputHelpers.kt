package com.margelo.nitro.app.t3terminal

import android.view.KeyEvent
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputConnectionWrapper
import android.widget.TextView

internal class TerminalEnterListener(
  private val isReadOnly: () -> Boolean,
  private val sendEnter: () -> Unit,
) : TextView.OnEditorActionListener {
  override fun onEditorAction(view: TextView?, actionId: Int, event: KeyEvent?): Boolean {
    if (isReadOnly()) return true
    val isKeyUp = event?.action == KeyEvent.ACTION_UP
    val isImeSend = actionId == EditorInfo.IME_ACTION_SEND && !isKeyUp
    val isHardwareEnter = event?.keyCode == KeyEvent.KEYCODE_ENTER ||
      event?.keyCode == KeyEvent.KEYCODE_NUMPAD_ENTER
    if (isImeSend || (isHardwareEnter && !isKeyUp)) sendEnter()
    return isImeSend || isHardwareEnter
  }
}

internal class TerminalNavigationKeyListener(
  private val send: (String) -> Unit,
) : View.OnKeyListener {
  override fun onKey(view: View?, keyCode: Int, event: KeyEvent): Boolean {
    val sequence = sequenceFor(keyCode, event) ?: return false
    if (event.action == KeyEvent.ACTION_DOWN) send(sequence)
    return true
  }

  private fun sequenceFor(keyCode: Int, event: KeyEvent): String? = when {
    keyCode == KeyEvent.KEYCODE_TAB && event.hasModifiers(KeyEvent.META_SHIFT_ON) -> "\u001b[Z"
    event.isCtrlPressed && !event.isAltPressed && !event.isMetaPressed -> controlSymbol(event)
    !event.hasNoModifiers() -> null
    keyCode == KeyEvent.KEYCODE_DPAD_UP -> "\u001b[A"
    keyCode == KeyEvent.KEYCODE_DPAD_DOWN -> "\u001b[B"
    keyCode == KeyEvent.KEYCODE_DPAD_RIGHT -> "\u001b[C"
    keyCode == KeyEvent.KEYCODE_DPAD_LEFT -> "\u001b[D"
    keyCode == KeyEvent.KEYCODE_TAB -> "\t"
    keyCode == KeyEvent.KEYCODE_ESCAPE -> "\u001b"
    else -> null
  }

  // Resolved without Ctrl, which Android maps to no character, so the keyboard layout decides.
  private fun controlSymbol(event: KeyEvent): String? =
    when (event.getUnicodeChar(event.metaState and KeyEvent.META_CTRL_MASK.inv()).toChar()) {
      ' ', '@' -> "\u0000"
      '[' -> "\u001b"
      '\\' -> "\u001c"
      ']' -> "\u001d"
      '^' -> "\u001e"
      '_' -> "\u001f"
      '?' -> "\u007f"
      else -> null
    }
}

private const val MAX_DELETE_LENGTH = 1024

internal class TerminalSentText {
  private val text = StringBuilder()
  private var deletedHighSurrogate = false

  fun append(sent: CharSequence) {
    discardDeletedSurrogate()
    text.append(sent)
    if (text.length > MAX_DELETE_LENGTH) text.delete(0, text.length - MAX_DELETE_LENGTH)
  }

  fun removeUnits(units: Int): Int {
    val start = (text.length - units).coerceAtLeast(0)
    val removed = units - (text.length - start) + text.codePointCount(start, text.length) -
      if (deletedHighSurrogate && units > 0) 1 else 0
    deletedHighSurrogate = start > 0 && start < text.length &&
      Character.isHighSurrogate(text[start - 1]) && Character.isLowSurrogate(text[start])
    text.setLength(start)
    return removed
  }

  fun removeCodePoints(count: Int): Int {
    discardDeletedSurrogate()
    val known = count.coerceAtMost(text.codePointCount(0, text.length))
    text.setLength(text.offsetByCodePoints(text.length, -known))
    return count
  }

  private fun discardDeletedSurrogate() {
    if (deletedHighSurrogate) text.setLength(text.length - 1)
    deletedHighSurrogate = false
  }
}

internal class TerminalInputConnection(
  target: InputConnection,
  private val sentText: TerminalSentText,
  private val canTrackDeletes: () -> Boolean,
  private val sendDeletes: (count: Int) -> Unit,
) : InputConnectionWrapper(target, true) {
  override fun deleteSurroundingText(beforeLength: Int, afterLength: Int): Boolean {
    if (beforeLength > 0 && canTrackDeletes()) {
      forwardDeletes(sentText.removeUnits(beforeLength))
    }
    return super.deleteSurroundingText(beforeLength, afterLength)
  }

  override fun deleteSurroundingTextInCodePoints(beforeLength: Int, afterLength: Int): Boolean {
    if (beforeLength > 0 && canTrackDeletes()) {
      forwardDeletes(sentText.removeCodePoints(beforeLength))
    }
    return super.deleteSurroundingTextInCodePoints(beforeLength, afterLength)
  }

  private fun forwardDeletes(count: Int) {
    sendDeletes(count.coerceAtMost(MAX_DELETE_LENGTH))
  }
}
