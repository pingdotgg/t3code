package com.margelo.nitro.app.t3uikit

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.text.Editable
import android.text.InputType
import android.text.SpannableStringBuilder
import android.text.Layout
import android.text.Spanned
import android.text.StaticLayout
import android.text.TextPaint
import android.text.TextUtils
import android.text.TextWatcher
import android.text.style.ReplacementSpan
import android.util.TypedValue
import android.view.Gravity
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.ViewConfiguration
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputConnectionWrapper
import android.view.inputmethod.InputMethodManager
import android.view.inputmethod.TextAttribute
import android.webkit.MimeTypeMap
import android.widget.EditText
import androidx.annotation.RequiresApi
import androidx.core.view.ViewCompat
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import java.io.File
import java.util.UUID
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.min
import kotlin.math.roundToInt

class HybridComposerEditorView
private constructor(
  override val nativeState: ViewState,
  private val editor: ComposerEditText,
) : HybridComposerEditorViewSpec(), NativeView, ViewOperations by nativeState {
  override var placeholder: String = ""
    set(value) {
      if (field == value) return
      field = value
      applyPlaceholder()
    }

  override var placeholderHint: String = ""
    set(value) {
      if (field == value) return
      field = value
      applyPlaceholder()
    }

  // A hinted placeholder is an offer the user can take: it shows whole, and an empty draft reports
  // its size, so the composer grows to fit it.
  private fun applyPlaceholder() {
    editor.placeholderText = placeholder
    editor.placeholderHintText = placeholderHint
    editor.hint = if (placeholderHint.isEmpty()) placeholder else hintedPlaceholder(placeholder, placeholderHint)
    reportContentSize()
  }

  private fun hintedPlaceholder(placeholder: String, hint: String): CharSequence =
    SpannableStringBuilder(placeholder).append("\u2002").append(hint, HintPillSpan, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)

  private fun hintLayout(hint: CharSequence, availableWidth: Int): StaticLayout =
    StaticLayout.Builder.obtain(hint, 0, hint.length, editor.paint, availableWidth)
      .setLineSpacing(editor.lineSpacingExtra, editor.lineSpacingMultiplier)
      .setIncludePad(editor.includeFontPadding)
      .build()

  // What reportContentSize would send for an empty draft showing this hinted placeholder at `width`.
  override fun measurePlaceholder(placeholder: String, hint: String, width: Double): ComposerContentSize {
    val density = editor.resources.displayMetrics.density
    val availableWidth =
      (width * density).toInt() - editor.compoundPaddingLeft - editor.compoundPaddingRight
    if (availableWidth <= 0) return ComposerContentSize(0.0, 0.0)
    val layout = hintLayout(hintedPlaceholder(placeholder, hint), availableWidth)
    val singleLineWidth = if (layout.lineCount <= 1) layout.getLineWidth(0) / density.toDouble() else 0.0
    return ComposerContentSize(singleLineWidth, layout.height / density.toDouble())
  }

  /** The hinted placeholder's layout while it shows; TextView keeps its own hint layout private. */
  private fun wrappedHintLayout(): Layout? {
    val hint = editor.hint
    val availableWidth = editor.width - editor.compoundPaddingLeft - editor.compoundPaddingRight
    if (placeholderHint.isEmpty() || !editor.text.isNullOrEmpty() || hint == null || availableWidth <= 0) {
      return null
    }
    return hintLayout(hint, availableWidth)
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
      editor.reapplyCurrentChips()
    }

  override var fontAsset: String = ""
    set(value) {
      if (field == value) return
      field = value
      editor.typeface = loadFontAsset(editor.context, value) ?: Typeface.DEFAULT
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
      val submitOnEnter = value == "send" || value == "submit"
      editor.imeOptions = if (submitOnEnter) {
        EditorInfo.IME_ACTION_SEND or EditorInfo.IME_FLAG_NO_EXTRACT_UI
      } else {
        EditorInfo.IME_FLAG_NO_EXTRACT_UI
      }
    }

  override var submitTitle: String = ""
  override var alternateSubmitTitle: String = ""

  override var textPasteThresholdBytes: Double = 0.0
    set(value) {
      field = value
      editor.textPasteThresholdBytes = value.toInt().coerceAtLeast(0)
    }

  override var maxInputChars: Double = 0.0
    set(value) {
      field = value
      editor.maxInputChars = value.toInt().coerceAtLeast(0)
    }

  private var onChange: Callback<(state: ComposerEditorState) -> Unit>? = null
  private var onSelectionChange: Callback<(state: ComposerEditorState) -> Unit>? = null
  private var onFocusChange: Callback<(focused: Boolean) -> Unit>? = null
  private var onSubmit: Callback<(alternate: Boolean) -> Unit>? = null
  private var onPasteImages: Callback<(urls: Array<String>, loading: Boolean, providerFailed: Boolean) -> Unit>? = null
  private var onPasteText: Callback<(text: String, state: ComposerEditorState) -> Unit>? = null
  private var onChipPress: Callback<(source: String, start: Double, end: Double) -> Unit>? = null
  private var onContentSizeChange: Callback<(width: Double, height: Double, viewWidth: Double) -> Unit>? = null
  private var lastHeight = -1.0
  private var lastLineWidth = -1.0
  private var lastViewWidth = -1.0
  private var lastReportedValue = ""
  private var lastReportedSelectionStart = 0
  private var lastReportedSelectionEnd = 0

  init {
    nativeState.bind(this)
    editor.onTextChanged = {
      val state = readDocument()
      lastReportedValue = state.text
      lastReportedSelectionStart = state.selectionStart.toInt()
      lastReportedSelectionEnd = state.selectionEnd.toInt()
      onChange?.callAndForget(state)
      reportContentSize()
    }
    editor.onSelection = {
      val state = readDocument()
      val selStart = state.selectionStart.toInt()
      val selEnd = state.selectionEnd.toInt()
      val selectionChanged =
        selStart != lastReportedSelectionStart || selEnd != lastReportedSelectionEnd
      // Android reports the edit's caret right after afterTextChanged, which already
      // sent it; skip that duplicate so only pure caret moves emit here.
      if (selectionChanged && state.text == lastReportedValue) {
        lastReportedSelectionStart = selStart
        lastReportedSelectionEnd = selEnd
        onSelectionChange?.callAndForget(state)
      }
    }
    editor.onChipTapped = { chip ->
      onChipPress?.callAndForget(chip.source, chip.start.toDouble(), chip.end.toDouble())
    }
    editor.onLargeTextPaste = { pastedText ->
      onPasteText?.callAndForget(pastedText, readDocument())
    }
    editor.onImagePaste = { urls, providerFailed ->
      onPasteImages?.callAndForget(urls.toTypedArray(), false, providerFailed)
    }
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
    editor.setOnKeyListener { _, keyCode, event ->
      if (event.action == KeyEvent.ACTION_DOWN && keyCode == KeyEvent.KEYCODE_ENTER) {
        val submitOnEnter = enterBehavior == "send" || enterBehavior == "submit"
        if (event.isCtrlPressed || event.isMetaPressed) {
          onSubmit?.callAndForget(event.isShiftPressed)
          return@setOnKeyListener true
        }
        if (submitOnEnter && !event.isShiftPressed) {
          onSubmit?.callAndForget(false)
          return@setOnKeyListener true
        }
      }
      false
    }
    editor.setOnEditorActionListener { _, actionId, event ->
      val submitOnEnter = enterBehavior == "send" || enterBehavior == "submit"
      if (
        actionId == EditorInfo.IME_ACTION_SEND ||
          (submitOnEnter &&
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

  private var documentId = 0.0

  override fun readDocument(): ComposerEditorState =
    ComposerEditorState(
      editor.text?.toString() ?: "",
      editor.selectionStart.coerceAtLeast(0).toDouble(),
      editor.selectionEnd.coerceAtLeast(0).toDouble(),
      documentId,
    )

  private fun reportContentSize() {
    val layout = wrappedHintLayout() ?: editor.layout ?: return
    val density = editor.resources.displayMetrics.density
    val height = layout.height / density.toDouble()
    val singleLineWidth = if (layout.lineCount <= 1) layout.getLineWidth(0) / density.toDouble() else 0.0
    val viewWidth = editor.width / density.toDouble()
    // The width decides when an expanded draft fits inline again, so it reports on its own.
    if (
      abs(height - lastHeight) < 0.5 &&
        abs(singleLineWidth - lastLineWidth) < 0.5 &&
        abs(viewWidth - lastViewWidth) < 0.5
    ) {
      return
    }
    lastHeight = height
    lastLineWidth = singleLineWidth
    lastViewWidth = viewWidth
    onContentSizeChange?.callAndForget(singleLineWidth, height, viewWidth)
  }

  override fun setDocument(state: ComposerEditorState, chips: Array<ComposerChip>) {
    editor.applying = true
    documentId = state.documentId
    editor.setText(state.text)
    editor.applyChipsToCurrentText(state.text, chips)
    val length = state.text.length
    val safeStart = state.selectionStart.toInt().coerceIn(0, length)
    val safeEnd = state.selectionEnd.toInt().coerceIn(0, length)
    editor.setSelection(safeStart, safeEnd)
    editor.applying = false
    lastReportedValue = state.text
    lastReportedSelectionStart = safeStart
    lastReportedSelectionEnd = safeEnd
    editor.lastCommittedText = state.text
    reportContentSize()
  }

  override fun setChips(text: String, chips: Array<ComposerChip>) {
    val current = editor.text?.toString() ?: ""
    if (current != text) return
    editor.applyChipsToCurrentText(text, chips)
    reportContentSize()
  }

  override fun setSelection(start: Double, end: Double) {
    val length = editor.text?.length ?: 0
    val safeStart = start.toInt().coerceIn(0, length)
    val safeEnd = end.toInt().coerceIn(0, length)
    editor.applying = true
    editor.setSelection(safeStart, safeEnd)
    editor.applying = false
    lastReportedSelectionStart = safeStart
    lastReportedSelectionEnd = safeEnd
  }

  override fun focusEditor() {
    editor.requestFocus()
    val input = editor.context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
    input?.showSoftInput(editor, InputMethodManager.SHOW_IMPLICIT)
  }

  override fun blurEditor() {
    editor.clearFocus()
    val input = editor.context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
    input?.hideSoftInputFromWindow(editor.windowToken, 0)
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

  override fun setOnPasteImages(
    listener: Callback<(urls: Array<String>, loading: Boolean, providerFailed: Boolean) -> Unit>?,
  ) {
    onPasteImages = listener
    editor.hasImagePasteHandler = listener != null
  }

  override fun setOnPasteText(
    listener: Callback<(text: String, state: ComposerEditorState) -> Unit>?,
  ) {
    onPasteText = listener
    editor.hasTextPasteHandler = listener != null
  }

  override fun setOnChipPress(
    listener: Callback<(source: String, start: Double, end: Double) -> Unit>?,
  ) {
    onChipPress = listener
  }

  override fun setOnContentSizeChange(
    listener: Callback<(width: Double, height: Double, viewWidth: Double) -> Unit>?,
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

    internal fun parseColor(value: String): Int? =
      try {
        val text = value.trim()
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

internal class ComposerChipSpan(
  val chip: ComposerChip,
  private val density: Float,
  private val maxWidthPx: Float,
  private val chipColor: Int,
) : ReplacementSpan() {
  private val chipTypeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
  private val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    color = Color.argb(30, Color.red(chipColor), Color.green(chipColor), Color.blue(chipColor))
  }
  private val borderPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
    style = Paint.Style.STROKE
    strokeWidth = 1f * density
    color = Color.argb(72, Color.red(chipColor), Color.green(chipColor), Color.blue(chipColor))
  }
  private val labelPaint = TextPaint(Paint.ANTI_ALIAS_FLAG)
  private val detailPaint = TextPaint(Paint.ANTI_ALIAS_FLAG)
  private val padH = 6f * density
  private val cornerRadius = 6f * density

  private fun configurePaints(base: Paint) {
    labelPaint.textSize = base.textSize * 0.92f
    labelPaint.typeface = chipTypeface
    labelPaint.color = chipColor
    detailPaint.textSize = base.textSize * 0.80f
    detailPaint.typeface = chipTypeface
    detailPaint.color = Color.argb(180, Color.red(chipColor), Color.green(chipColor), Color.blue(chipColor))
  }

  override fun getSize(
    paint: Paint,
    text: CharSequence?,
    start: Int,
    end: Int,
    fm: Paint.FontMetricsInt?,
  ): Int {
    configurePaints(paint)
    val detail = if (chip.detail.isEmpty()) "" else " ${chip.detail}"
    val detailW = if (detail.isEmpty()) 0f else detailPaint.measureText(detail)
    val labelW = labelPaint.measureText(chip.label)
    val total = ceil(min(maxWidthPx, labelW + detailW + padH * 2f)).toInt()
    return total.coerceAtLeast((24f * density).roundToInt())
  }

  override fun draw(
    canvas: Canvas,
    text: CharSequence?,
    start: Int,
    end: Int,
    x: Float,
    top: Int,
    y: Int,
    bottom: Int,
    paint: Paint,
  ) {
    configurePaints(paint)
    val width = getSize(paint, text, start, end, null).toFloat()
    val metrics = labelPaint.fontMetrics
    val pillTop = y + metrics.ascent - 2f * density
    val pillBottom = y + metrics.descent + 2f * density
    val rect = RectF(x, pillTop, x + width, pillBottom)
    canvas.drawRoundRect(rect, cornerRadius, cornerRadius, bgPaint)
    canvas.drawRoundRect(rect, cornerRadius, cornerRadius, borderPaint)

    val detail = if (chip.detail.isEmpty()) "" else " ${chip.detail}"
    val detailW = if (detail.isEmpty()) 0f else detailPaint.measureText(detail)
    val availableLabel = (width - padH * 2f - detailW).coerceAtLeast(0f)
    val displayLabel = TextUtils.ellipsize(
      chip.label,
      labelPaint,
      availableLabel,
      TextUtils.TruncateAt.MIDDLE,
    ).toString()
    val textX = x + padH
    canvas.drawText(displayLabel, textX, y.toFloat(), labelPaint)
    if (detail.isNotEmpty()) {
      canvas.drawText(detail, textX + labelPaint.measureText(displayLabel), y.toFloat(), detailPaint)
    }
  }
}

class ComposerEditText(context: Context) : EditText(context) {
  var applying = false
  var placeholderText = ""
  var placeholderHintText = ""
  var lastCommittedText = ""
  var textPasteThresholdBytes = 0
  var maxInputChars = 0
  var hasImagePasteHandler = false
  var hasTextPasteHandler = false
  var onTextChanged: (() -> Unit)? = null
  var onSelection: (() -> Unit)? = null
  var onChipTapped: ((ComposerChip) -> Unit)? = null
  var onLargeTextPaste: ((String) -> Unit)? = null
  var onImagePaste: ((List<String>, Boolean) -> Unit)? = null

  private var activeChips: Array<ComposerChip> = emptyArray()
  private var downX = 0f
  private var downY = 0f
  private var touchDragged = false
  private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop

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

    ViewCompat.setOnReceiveContentListener(this, arrayOf("image/*", "text/plain")) { _, payload ->
      val clip = payload.clip
      if (pasteImages(clip)) return@setOnReceiveContentListener null
      if (hasTextPasteHandler) {
        val text = (0 until clip.itemCount)
          .mapNotNull { clip.getItemAt(it).coerceToText(context)?.toString() }
          .joinToString("\n")
        if (shouldInterceptLargeTextPaste(text)) {
          onLargeTextPaste?.invoke(text)
          return@setOnReceiveContentListener null
        }
      }
      payload
    }

    addTextChangedListener(
      object : TextWatcher {
        private var pendingAtomicDelete: Pair<Int, Int>? = null

        override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {
          if (applying) return
          pendingAtomicDelete = null
          if (s !is Spanned || count <= 0 || after != 0) return
          // Atomic deletion across a chip removes only the remaining chip fragment(s).
          val deleteEnd = start + count
          val spans = s.getSpans(start, deleteEnd, ComposerChipSpan::class.java)
          var remainingStart = start
          var remainingEnd = deleteEnd
          var hasPartialChip = false
          for (span in spans) {
            val spanStart = s.getSpanStart(span)
            val spanEnd = s.getSpanEnd(span)
            if (
              spanStart in 0 until spanEnd &&
              spanStart < deleteEnd &&
              spanEnd > start &&
              (start > spanStart || deleteEnd < spanEnd)
            ) {
              hasPartialChip = true
              if (spanStart < remainingStart) remainingStart = spanStart
              if (spanEnd > remainingEnd) remainingEnd = spanEnd
            }
          }
          if (hasPartialChip) {
            val postDeleteEnd = remainingEnd - count
            if (remainingStart < postDeleteEnd) {
              pendingAtomicDelete = remainingStart to postDeleteEnd
            }
          }
        }

        override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}

        override fun afterTextChanged(s: Editable?) {
          if (applying) return
          val deleteRange = pendingAtomicDelete
          pendingAtomicDelete = null
          if (deleteRange != null && s != null) {
            val (a, b) = deleteRange
            val adjustedEnd = b.coerceAtMost(s.length)
            if (a in 0 until adjustedEnd) {
              applying = true
              try {
                s.delete(a, adjustedEnd)
              } finally {
                applying = false
              }
            }
          }
          val fallbackSuggestion =
            if (s != null && lastCommittedText.isEmpty()) suggestedPromptForLeadingSpace(s) else null
          if (fallbackSuggestion != null && s != null) {
            applying = true
            try {
              s.replace(0, s.length, fallbackSuggestion)
              setSelection(fallbackSuggestion.length)
            } finally {
              applying = false
            }
            val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
            imm?.updateSelection(
              this@ComposerEditText,
              fallbackSuggestion.length,
              fallbackSuggestion.length,
              -1,
              -1,
            )
          }
          lastCommittedText = s?.toString() ?: ""
          onTextChanged?.invoke()
        }
      },
    )
  }

  private fun suggestedPromptForLeadingSpace(input: CharSequence?): String? {
    val hasSuggestion = placeholderHintText.isNotEmpty() && placeholderText.isNotEmpty()
    val raw = input?.toString()
    val isSpace = raw == " " || raw == "\u3000"
    return if (isEnabled && hasSuggestion && isSpace) placeholderText else null
  }

  private fun suggestedPromptForEmptySpace(input: CharSequence?): String? =
    if (text.isNullOrEmpty()) suggestedPromptForLeadingSpace(input) else null

  private fun acceptSuggestionOnSpace(event: KeyEvent): Boolean {
    val suggestion =
      if (event.hasNoModifiers() && event.repeatCount == 0) {
        suggestedPromptForEmptySpace(" ")
      } else {
        null
      }
    if (suggestion != null) {
      val editable = editableText
      if (editable != null) {
        editable.replace(0, editable.length, suggestion)
      } else {
        setText(suggestion)
      }
      if (selectionStart != suggestion.length || selectionEnd != suggestion.length) {
        setSelection(suggestion.length)
      }
    }
    return suggestion != null
  }

  override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
    val handled = keyCode == KeyEvent.KEYCODE_SPACE && acceptSuggestionOnSpace(event)
    return handled || super.onKeyDown(keyCode, event)
  }

  override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection? {
    val connection = super.onCreateInputConnection(outAttrs) ?: return null
    return object : InputConnectionWrapper(connection, false) {
      override fun commitText(text: CharSequence?, newCursorPosition: Int): Boolean {
        // Accept prompt suggestions before BaseInputConnection places the caret at offset 1.
        val suggestion = suggestedPromptForEmptySpace(text)
        if (suggestion != null) return super.commitText(suggestion, 1)
        return super.commitText(text, newCursorPosition)
      }

      @RequiresApi(Build.VERSION_CODES.TIRAMISU)
      override fun commitText(
        text: CharSequence,
        newCursorPosition: Int,
        textAttribute: TextAttribute?,
      ): Boolean {
        val suggestion = suggestedPromptForEmptySpace(text)
        if (suggestion != null) return super.commitText(suggestion, 1, null)
        return super.commitText(text, newCursorPosition, textAttribute)
      }

      override fun setComposingText(text: CharSequence?, newCursorPosition: Int): Boolean {
        val suggestion = suggestedPromptForEmptySpace(text)
        if (suggestion != null) return super.commitText(suggestion, 1)
        return super.setComposingText(text, newCursorPosition)
      }

      @RequiresApi(Build.VERSION_CODES.TIRAMISU)
      override fun setComposingText(
        text: CharSequence,
        newCursorPosition: Int,
        textAttribute: TextAttribute?,
      ): Boolean {
        val suggestion = suggestedPromptForEmptySpace(text)
        if (suggestion != null) return super.commitText(suggestion, 1, null)
        return super.setComposingText(text, newCursorPosition, textAttribute)
      }

      @RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
      override fun replaceText(
        start: Int,
        end: Int,
        text: CharSequence,
        newCursorPosition: Int,
        textAttribute: TextAttribute?,
      ): Boolean {
        val suggestion = if (start == 0 && end == 0) suggestedPromptForEmptySpace(text) else null
        if (suggestion != null) return super.replaceText(0, 0, suggestion, 1, null)
        return super.replaceText(start, end, text, newCursorPosition, textAttribute)
      }
    }
  }

  fun reapplyCurrentChips() {
    val current = text?.toString() ?: return
    if (activeChips.isNotEmpty()) {
      applyChipsToCurrentText(current, activeChips)
    }
  }

  fun applyChipsToCurrentText(expectedText: String, chips: Array<ComposerChip>) {
    activeChips = chips
    val editable = text ?: return
    if (editable.toString() != expectedText) return
    val existing = editable.getSpans(0, editable.length, ComposerChipSpan::class.java)
    val prevApplying = applying
    applying = true
    for (span in existing) editable.removeSpan(span)
    val density = resources.displayMetrics.density
    val maxWidth = (width.takeIf { it > 0 }?.toFloat() ?: (280f * density)) * 0.85f
    val defaultColor = currentTextColor
    for (chip in chips) {
      val start = chip.start.toInt()
      val end = chip.end.toInt()
      if (start < 0 || end <= start || end > editable.length) continue
      if (editable.substring(start, end) != chip.source) continue
      val color = HybridComposerEditorView.parseColor(chip.color) ?: defaultColor
      editable.setSpan(
        ComposerChipSpan(chip, density, maxWidth, color),
        start,
        end,
        Spanned.SPAN_EXCLUSIVE_EXCLUSIVE,
      )
    }
    applying = prevApplying
  }

  override fun onSelectionChanged(selStart: Int, selEnd: Int) {
    super.onSelectionChanged(selStart, selEnd)
    if (applying) return
    val spanned = text as? Spanned
    if (spanned != null && selStart == selEnd) {
      val inside = spanned.getSpans(selStart, selStart, ComposerChipSpan::class.java)
        .firstOrNull { selStart > spanned.getSpanStart(it) && selStart < spanned.getSpanEnd(it) }
      if (inside != null) {
        val spanStart = spanned.getSpanStart(inside)
        val spanEnd = spanned.getSpanEnd(inside)
        val snap = if (selStart - spanStart < spanEnd - selStart) spanStart else spanEnd
        applying = true
        setSelection(snap)
        applying = false
      }
    }
    onSelection?.invoke()
  }

  override fun onTouchEvent(event: MotionEvent): Boolean {
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        downX = event.x
        downY = event.y
        touchDragged = false
      }
      // Latched until the touch ends, so sliding back within slop does not re-arm the long press.
      MotionEvent.ACTION_MOVE ->
        touchDragged = touchDragged || (
          event.getToolType(0) == MotionEvent.TOOL_TYPE_FINGER &&
            (abs(event.x - downX) >= touchSlop || abs(event.y - downY) >= touchSlop)
          )
      MotionEvent.ACTION_CANCEL -> touchDragged = false
      MotionEvent.ACTION_UP -> {
        touchDragged = false
        if (abs(event.x - downX) < touchSlop && abs(event.y - downY) < touchSlop) {
          val hit = findChipAt(event.x, event.y)
          if (hit != null) {
            onChipTapped?.invoke(hit.chip)
            return true
          }
        }
      }
    }
    return super.onTouchEvent(event)
  }

  // Touch drops a pending long press only if a drag scrolls, so at a scroll limit it would select.
  override fun performLongClick(): Boolean = !touchDragged && super.performLongClick()

  override fun onTextContextMenuItem(id: Int): Boolean {
    if (id == android.R.id.paste || id == android.R.id.pasteAsPlainText) {
      val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
      val clip = cm?.primaryClip
      if (clip != null && clip.itemCount > 0) {
        if (pasteImages(clip)) return true
        if (hasTextPasteHandler) {
          val pasted = clip.getItemAt(0).coerceToText(context)?.toString().orEmpty()
          if (shouldInterceptLargeTextPaste(pasted)) {
            onLargeTextPaste?.invoke(pasted)
            return true
          }
        }
      }
    }
    return super.onTextContextMenuItem(id)
  }

  private fun shouldInterceptLargeTextPaste(pasted: String): Boolean {
    if (pasted.isEmpty()) return false
    if (textPasteThresholdBytes > 0 && pasted.toByteArray(Charsets.UTF_8).size >= textPasteThresholdBytes) {
      return true
    }
    if (maxInputChars > 0) {
      val currentLen = text?.length ?: 0
      val selectedLen = abs(selectionEnd - selectionStart)
      if (currentLen - selectedLen + pasted.length > maxInputChars) return true
    }
    return false
  }

  private fun pasteImages(clip: ClipData): Boolean {
    if (!hasImagePasteHandler) return false
    val urls = ArrayList<String>()
    var failed = false
    for (i in 0 until clip.itemCount) {
      val uri = clip.getItemAt(i).uri ?: continue
      val mime = context.contentResolver.getType(uri) ?: continue
      if (!mime.startsWith("image/")) continue
      val url = copyImageUriToTempFile(uri, mime)
      if (url == null) failed = true else urls.add(url)
    }
    if (urls.isEmpty() && !failed) return false
    onImagePaste?.invoke(urls, failed)
    return true
  }

  private fun copyImageUriToTempFile(uri: Uri, mime: String): String? {
    return try {
      val ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime) ?: "png"
      val dir = File(context.cacheDir, "t3code/pasted-images").apply { mkdirs() }
      val dest = File(dir, "paste-${UUID.randomUUID()}.$ext")
      context.contentResolver.openInputStream(uri)?.use { input ->
        dest.outputStream().use { output -> input.copyTo(output) }
      } ?: return null
      Uri.fromFile(dest).toString()
    } catch (_: Throwable) {
      null
    }
  }

  private fun findChipAt(x: Float, y: Float): ComposerChipSpan? {
    val currentLayout = layout ?: return null
    val spanned = text as? Spanned ?: return null
    val adjX = x - totalPaddingLeft + scrollX
    val adjY = y - totalPaddingTop + scrollY
    val line = currentLayout.getLineForVertical(adjY.toInt().coerceIn(0, currentLayout.height))
    val offset = currentLayout.getOffsetForHorizontal(line, adjX)
    return spanned.getSpans(offset, offset, ComposerChipSpan::class.java).firstOrNull()
      ?: if (offset > 0) spanned.getSpans(offset - 1, offset, ComposerChipSpan::class.java).firstOrNull() else null
  }
}

/** An outlined pill around the hint, like web's keyboard hint; one unbreakable span. */
private object HintPillSpan : ReplacementSpan() {
  private fun textPaint(paint: Paint) = TextPaint(paint).apply { textSize = paint.textSize * 0.8f }

  private fun padding(paint: Paint) = paint.textSize * 0.4f

  override fun getSize(
    paint: Paint,
    text: CharSequence?,
    start: Int,
    end: Int,
    fm: Paint.FontMetricsInt?,
  ): Int = ceil(textPaint(paint).measureText(text, start, end) + 2 * padding(paint)).toInt()

  override fun draw(
    canvas: Canvas,
    text: CharSequence?,
    start: Int,
    end: Int,
    x: Float,
    top: Int,
    y: Int,
    bottom: Int,
    paint: Paint,
  ) {
    val label = textPaint(paint)
    val metrics = label.fontMetrics
    val stroke = paint.textSize / 16f
    val height = metrics.descent - metrics.ascent + paint.textSize * 0.12f
    val center = y + (paint.fontMetrics.ascent + paint.fontMetrics.descent) / 2
    val width = label.measureText(text, start, end) + 2 * padding(paint)
    val outline = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      style = Paint.Style.STROKE
      strokeWidth = stroke
      color = paint.color
      alpha = paint.alpha * 2 / 5
    }
    canvas.drawRoundRect(
      RectF(x + stroke / 2, center - height / 2, x + width - stroke / 2, center + height / 2),
      height / 2,
      height / 2,
      outline,
    )
    if (text != null) {
      val baseline = center - (metrics.ascent + metrics.descent) / 2
      canvas.drawText(text, start, end, x + padding(paint), baseline, label)
    }
  }
}
