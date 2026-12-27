package com.margelo.nitro.app.t3uikit

import android.graphics.Color
import android.text.Editable
import android.text.InputType
import android.text.TextWatcher
import android.text.method.HideReturnsTransformationMethod
import android.text.method.PasswordTransformationMethod
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

private const val HIDDEN =
  InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD or
    InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
private const val SHOWN =
  InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD or
    InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
private const val EMAIL =
  InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS or
    InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS

/**
 * A one-line EditText kept out of the keyboard's suggestions and of autofill, like apps/mobile's
 * SecretTextInput, unless `credential` opts it into password autofill. Both variations are password types, so a revealed key is not learned either.
 */
class HybridSecureTextFieldView
private constructor(
  override val nativeState: ViewState,
  private val input: EditText,
) : HybridSecureTextFieldViewSpec(), NativeView, ViewOperations by nativeState {

  override var placeholder: String = ""
    set(value) {
      if (field == value) return
      field = value
      styleDirty = true
    }

  override var textColor: String = ""
    set(value) {
      if (field == value) return
      field = value
      styleDirty = true
    }

  override var placeholderColor: String = ""
    set(value) {
      if (field == value) return
      field = value
      styleDirty = true
    }

  override var fontSize: Double = 17.0
    set(value) {
      if (field == value) return
      field = value
      styleDirty = true
    }

  override var revealed: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      applyMasking(input, value, credential)
    }

  override var editable: Boolean = true
    set(value) {
      field = value
      input.isEnabled = value
    }

  override var credential: String = ""
    set(value) {
      if (field == value) return
      field = value
      val hint =
        when (value) {
          "username" -> View.AUTOFILL_HINT_USERNAME
          "password" -> View.AUTOFILL_HINT_PASSWORD
          else -> null
        }
      if (hint == null) {
        input.setAutofillHints(*emptyArray<String>())
        input.importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
      } else {
        input.setAutofillHints(hint)
        input.importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_YES
      }
      applyMasking(input, revealed, value)
    }

  private var styleDirty = true
  private var onChange: Callback<(text: String) -> Unit>? = null
  private var onSubmit: Callback<(text: String) -> Unit>? = null

  init {
    nativeState.bind(this)
    input.addTextChangedListener(
      object : TextWatcher {
        override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}

        override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}

        override fun afterTextChanged(s: Editable?) {
          onChange?.callAndForget(s?.toString() ?: "")
        }
      },
    )
    input.setOnEditorActionListener { _, actionId, _ ->
      if (actionId != EditorInfo.IME_ACTION_DONE) return@setOnEditorActionListener false
      onSubmit?.callAndForget(input.text?.toString() ?: "")
      true
    }
  }

  override fun clear() {
    input.setText("")
  }

  override fun focusField() {
    input.requestFocus()
    val keyboard = input.context.getSystemService(InputMethodManager::class.java)
    keyboard?.showSoftInput(input, InputMethodManager.SHOW_IMPLICIT)
  }

  override fun setOnChange(listener: Callback<(text: String) -> Unit>?) {
    onChange = listener
  }

  override fun setOnSubmit(listener: Callback<(text: String) -> Unit>?) {
    onSubmit = listener
  }

  override fun afterUpdate() {
    nativeState.afterUpdate()
    if (!styleDirty) return
    styleDirty = false
    input.hint = placeholder
    input.setTextColor(parseColor(textColor, Color.BLACK))
    input.setHintTextColor(parseColor(placeholderColor, Color.GRAY))
    input.setTextSize(TypedValue.COMPLEX_UNIT_SP, if (fontSize > 0) fontSize.toFloat() else 17f)
  }

  private fun parseColor(value: String, fallback: Int): Int {
    if (value.isBlank()) return fallback
    return try {
      Color.parseColor(value.trim())
    } catch (_: IllegalArgumentException) {
      fallback
    }
  }

  companion object : HybridSecureTextFieldViewSpec.Companion {
    // Single-line mode and input type each replace the transformation, so the mask is set last.
    private fun applyMasking(input: EditText, revealed: Boolean, credential: String) {
      val selection = input.selectionEnd
      input.inputType =
        if (!revealed) HIDDEN else if (credential == "username") EMAIL else SHOWN
      input.transformationMethod =
        if (revealed) HideReturnsTransformationMethod.getInstance()
        else PasswordTransformationMethod.getInstance()
      if (selection >= 0) input.setSelection(selection.coerceAtMost(input.length()))
    }

    override fun constructor(): HybridSecureTextFieldView {
      val input =
        EditText(AndroidHost.context).apply {
          isSingleLine = true
          imeOptions = EditorInfo.IME_ACTION_DONE or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
          importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
          gravity = Gravity.CENTER_VERTICAL
          background = null
          setPadding(0, 0, 0, 0)
        }
      applyMasking(input, revealed = false, credential = "")
      return HybridSecureTextFieldView(ViewState(input), input)
    }
  }
}
