package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.graphics.Color
import android.text.Editable
import android.text.InputType
import android.text.TextWatcher
import android.util.TypedValue
import android.view.Gravity
import android.view.KeyEvent
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

// Multi-line Android composer EditText with IME submit action and clean vertical alignment.
class HybridComposerEditorView
private constructor(
  override val nativeState: ViewState,
  private val editor: ComposerEditText,
) : HybridComposerEditorViewSpec(), NativeView, ViewOperations by nativeState {
  override var placeholder: String = ""
    set(value) {
      if (field == value) return
      field = value
      editor.hint = value
    }

  override var textColor: String = ""
    set(value) {
      if (field == value) return
      field = value
      parseColor(value)?.let { editor.setTextColor(it) }
    }

  override var placeholderColor: String = ""
    set(value) {
      if (field == value) return
      field = value
      parseColor(value)?.let { editor.setHintTextColor(it) }
    }

  override var fontSize: Double = 17.0
    set(value) {
      if (field == value) return
      field = value
      editor.setTextSize(TypedValue.COMPLEX_UNIT_SP, value.toFloat())
    }

  override var lineHeight: Double = 22.0
  override var contentInsetVertical: Double = 0.0
    set(value) {
      if (field == value) return
      field = value
      val inset = (value * editor.resources.displayMetrics.density).toInt()
      editor.setPadding(0, inset, 0, inset)
    }

  override var editable: Boolean = true
    set(value) {
      if (field == value) return
      field = value
      editor.isEnabled = value
    }

  override var scrollEnabled: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      editor.isVerticalScrollBarEnabled = value
    }

  override var enterBehavior: String = "newline"
    set(value) {
      if (field == value) return
      field = value
      editor.imeOptions = if (value == "submit") {
        EditorInfo.IME_ACTION_SEND or EditorInfo.IME_FLAG_NO_EXTRACT_UI
      } else {
        EditorInfo.IME_FLAG_NO_EXTRACT_UI
      }
    }

  override var submitTitle: String = ""
  override var alternateSubmitTitle: String = ""
  override var textPasteThresholdBytes: Double = 0.0
  override var maxInputChars: Double = 0.0

  private var onChange: Callback<(state: ComposerEditorState) -> Unit>? = null
  private var onSelectionChange: Callback<(state: ComposerEditorState) -> Unit>? = null
  private var onFocusChange: Callback<(focused: Boolean) -> Unit>? = null
  private var onSubmit: Callback<(alternate: Boolean) -> Unit>? = null
  private var onContentSizeChange: Callback<(width: Double, height: Double, viewWidth: Double) -> Unit>? = null
  private var lastHeight = -1.0

  init {
    nativeState.bind(this)
    editor.onTextChanged = {
      onChange?.callAndForget(state())
      reportContentSize()
    }
    editor.onSelection = { onSelectionChange?.callAndForget(state()) }
    editor.setOnFocusChangeListener { _, focused ->
      onFocusChange?.callAndForget(focused)
      if (focused) {
        editor.post {
          val input = editor.context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
          input?.showSoftInput(editor, InputMethodManager.SHOW_IMPLICIT)
        }
      }
    }
    editor.setOnClickListener {
      if (editable && !editor.hasFocus()) {
        focusEditor()
      } else if (editable) {
        val input = editor.context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
        input?.showSoftInput(editor, InputMethodManager.SHOW_IMPLICIT)
      }
    }
    editor.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> reportContentSize() }
    editor.setOnEditorActionListener { _, actionId, event ->
      if (
        actionId == EditorInfo.IME_ACTION_SEND ||
          (enterBehavior == "submit" &&
            event != null &&
            event.keyCode == KeyEvent.KEYCODE_ENTER &&
            event.action == KeyEvent.ACTION_DOWN &&
            !event.isShiftPressed)
      ) {
        onSubmit?.callAndForget(false)
        true
      } else {
        false
      }
    }
  }

  private fun state(): ComposerEditorState =
    ComposerEditorState(
      editor.text?.toString() ?: "",
      editor.selectionStart.coerceAtLeast(0).toDouble(),
      editor.selectionEnd.coerceAtLeast(0).toDouble(),
    )

  private fun reportContentSize() {
    val layout = editor.layout ?: return
    val density = editor.resources.displayMetrics.density
    val height = layout.height / density.toDouble()
    if (kotlin.math.abs(height - lastHeight) < 0.5) return
    lastHeight = height
    onContentSizeChange?.callAndForget(0.0, height, editor.width / density.toDouble())
  }

  override fun setDocument(state: ComposerEditorState, chips: Array<ComposerChip>) {
    editor.applying = true
    editor.setText(state.text)
    val length = state.text.length
    editor.setSelection(
      state.selectionStart.toInt().coerceIn(0, length),
      state.selectionEnd.toInt().coerceIn(0, length),
    )
    editor.applying = false
    reportContentSize()
  }

  override fun setChips(text: String, chips: Array<ComposerChip>) = Unit

  override fun setSelection(start: Double, end: Double) {
    val length = editor.text?.length ?: 0
    editor.applying = true
    editor.setSelection(start.toInt().coerceIn(0, length), end.toInt().coerceIn(0, length))
    editor.applying = false
  }

  override fun focusEditor() {
    editor.requestFocus()
    val input = editor.context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
    input.showSoftInput(editor, InputMethodManager.SHOW_IMPLICIT)
  }

  override fun blurEditor() {
    editor.clearFocus()
    val input = editor.context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
    input.hideSoftInputFromWindow(editor.windowToken, 0)
  }

  override fun setOnChange(listener: Callback<(state: ComposerEditorState) -> Unit>?) {
    onChange = listener
  }

  override fun setOnSelectionChange(listener: Callback<(state: ComposerEditorState) -> Unit>?) {
    onSelectionChange = listener
  }

  override fun setOnFocusChange(listener: Callback<(focused: Boolean) -> Unit>?) {
    onFocusChange = listener
  }

  override fun setOnSubmit(listener: Callback<(alternate: Boolean) -> Unit>?) {
    onSubmit = listener
  }

  override fun setOnPasteImages(listener: Callback<(urls: Array<String>) -> Unit>?) = Unit

  override fun setOnPasteText(
    listener: Callback<(text: String, state: ComposerEditorState) -> Unit>?
  ) = Unit

  override fun setOnChipPress(
    listener: Callback<(source: String, start: Double, end: Double) -> Unit>?
  ) = Unit

  override fun setOnContentSizeChange(
    listener: Callback<(width: Double, height: Double, viewWidth: Double) -> Unit>?
  ) {
    onContentSizeChange = listener
    lastHeight = -1.0
    reportContentSize()
  }

  companion object : HybridComposerEditorViewSpec.Companion {
    override fun constructor(): HybridComposerEditorView {
      val editor = ComposerEditText(AndroidHost.context)
      return HybridComposerEditorView(ViewState(editor), editor)
    }

    private fun parseColor(value: String): Int? =
      try {
        val text = value.trim()
        // CSS #rrggbbaa; Android reads #aarrggbb.
        if (text.length == 9 && text.startsWith("#")) {
          Color.parseColor("#" + text.substring(7) + text.substring(1, 7))
        } else {
          Color.parseColor(text)
        }
      } catch (_: IllegalArgumentException) {
        null
      }
  }
}

class ComposerEditText(context: Context) : EditText(context) {
  var applying = false
  var onTextChanged: (() -> Unit)? = null
  var onSelection: (() -> Unit)? = null

  init {
    background = null
    includeFontPadding = false
    gravity = Gravity.CENTER_VERTICAL or Gravity.START
    inputType =
      InputType.TYPE_CLASS_TEXT or
        InputType.TYPE_TEXT_FLAG_MULTI_LINE or
        InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
    setSingleLine(false)
    setHorizontallyScrolling(false)
    addTextChangedListener(
      object : TextWatcher {
        override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}

        override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}

        override fun afterTextChanged(s: Editable?) {
          if (!applying) onTextChanged?.invoke()
        }
      }
    )
  }

  override fun onSelectionChanged(selStart: Int, selEnd: Int) {
    super.onSelectionChanged(selStart, selEnd)
    if (!applying) onSelection?.invoke()
  }
}
