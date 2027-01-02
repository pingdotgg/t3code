package com.margelo.nitro.app.t3terminal

import android.content.ClipboardManager
import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.text.Editable
import android.text.InputType
import android.text.TextWatcher
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsAnimationCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.max

class T3TerminalView(context: Context) : LinearLayout(context) {
  private val density = resources.displayMetrics.density
  private val canvasHost = FrameLayout(context)
  private val terminalCanvas = TerminalCanvasView(context)
  private val sentText = TerminalSentText()

  private val accessoryBar = LinearLayout(context).apply {
    orientation = HORIZONTAL
    gravity = Gravity.CENTER_VERTICAL
    visibility = View.GONE
  }
  private val accessoryScroll = HorizontalScrollView(context).apply {
    isHorizontalScrollBarEnabled = false
  }
  private val accessoryLeading = LinearLayout(context).apply {
    orientation = HORIZONTAL
    gravity = Gravity.CENTER_VERTICAL
  }
  private val accessoryTrailing = LinearLayout(context).apply {
    orientation = HORIZONTAL
    gravity = Gravity.CENTER_VERTICAL
  }
  private val accessoryDivider = View(context)

  private val inputView = object : EditText(context) {
    override fun getAutofillType(): Int = View.AUTOFILL_TYPE_NONE

    override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection? =
      super.onCreateInputConnection(outAttrs)?.let { connection ->
        TerminalInputConnection(connection, sentText, { !readOnly }) { count ->
          if (!readOnly) onInput?.invoke("\u007F".repeat(count))
        }
      }

    override fun onTextContextMenuItem(id: Int): Boolean {
      if (id == android.R.id.paste || id == android.R.id.pasteAsPlainText) {
        if (!readOnly) {
          val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
          val text = cm?.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)
            ?.coerceToText(context)?.toString()
          if (!text.isNullOrEmpty()) {
            onPaste?.invoke(text)
            return true
          }
        }
      }
      return super.onTextContextMenuItem(id)
    }
  }

  var onInput: ((String) -> Unit)? = null
  var onPaste: ((String) -> Unit)? = null
  var onResize: ((cols: Int, rows: Int) -> Unit)? = null
    set(value) {
      field = value
      if (value != null && measuredCols > 0 && measuredRows > 0) {
        post {
          if (onResize === value && measuredCols > 0 && measuredRows > 0) {
            value.invoke(measuredCols, measuredRows)
          }
        }
      }
    }
  var onCapture: ((String) -> Unit)? = null
  var onAccessoryAction: ((String) -> Unit)? = null

  private var terminalHandle = 0L
  private var streamedOutput: TerminalOutputBuffer? = null
  // Bytes at the end of streamedOutput that no terminal has read, so their queries are unanswered.
  private var unreadBytes = 0
  private var cols = 0
  private var rows = 0
  private var cellSize = 0 to 0
  private var measuredCols = 0
  private var measuredRows = 0
  private var clearingInput = false
  private var imeBottomInsetPx = 0

  private var backgroundColorValue = Color.parseColor("#24292E")
  private var foregroundColorValue = Color.parseColor("#D1D5DA")
  private var cursorColorValue = Color.parseColor("#009FFF")
  private var paletteColors = IntArray(0)

  var terminalKey: String = ""
    set(value) {
      if (field == value) return
      val hadKey = field.isNotEmpty()
      field = value
      contentDescription = "t3-terminal-$value"
      if (hadKey) {
        streamedOutput = null
        unreadBytes = 0
        recreateTerminal()
      }
    }

  var fontSize: Float = 10f
    set(value) {
      if (field == value || value <= 0f) return
      field = value
      terminalCanvas.fontSizeSp = value
      inputView.textSize = max(value, 13f)
      emitResize()
    }

  var fontFamily: String = "ui-monospace"
    set(value) {
      if (field == value) return
      field = value
      terminalCanvas.fontFamily = value
      emitResize()
    }

  var appearanceScheme: String = "dark"
    set(value) {
      if (field == value) return
      field = value
      rebuildAccessoryBar()
    }

  var sharedGrid: List<Int> = emptyList()
    set(value) {
      if (field == value) return
      field = value
      applyGrid()
    }

  var themeConfig: String = ""
    set(value) {
      if (field == value) return
      field = value
      parseThemeConfig(value)
      applyTheme()
    }

  var backgroundColorHex: String = "#24292E"
    set(value) {
      if (field == value) return
      field = value
      backgroundColorValue = parseColor(value, backgroundColorValue)
      applyTheme()
    }

  var focusRequest: Double = 0.0
    set(value) {
      val previous = field
      field = value
      if (value != previous && value > 0) {
        requestKeyboardFocus()
      }
    }

  var readOnly: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      inputView.isEnabled = !value
      if (value) {
        inputView.clearFocus()
        hideKeyboard()
      }
      accessoryDivider.visibility =
      if (accessoryLeading.childCount > 0 && accessoryTrailing.childCount > 0) View.VISIBLE else View.GONE
    updateAccessoryVisibility()
    }

  var autoFocus: Boolean = true
    set(value) {
      field = value
      if (value && isAttachedToWindow) {
        requestKeyboardFocus()
      } else if (!value) {
        inputView.clearFocus()
        hideKeyboard()
      }
    }

  var captureRequest: Double = 0.0
    set(value) {
      if (field == value || value <= 0) return
      field = value
      val frame = if (terminalHandle != 0L) {
        TerminalFrame.decode(GhosttyBridge.nativeSnapshot(terminalHandle))
      } else {
        null
      }
      val text = frame?.let { snapshot ->
        (0 until snapshot.rows).joinToString("\n") { row ->
          (0 until snapshot.cols).joinToString("") { col ->
            snapshot.cellText[row * snapshot.cols + col]
          }.trimEnd()
        }
      } ?: ""
      onCapture?.invoke(text)
    }

  private val accessoryKeys = HashMap<String, View>()
  private var accessoryLayout: String? = null

  var accessoryJson: String = ""
    set(value) {
      if (field == value) return
      field = value
      rebuildAccessoryBar()
    }

  init {
    orientation = VERTICAL
    terminalCanvas.fontSizeSp = fontSize
    // Hardware keys need input focus even while the soft keyboard stays closed.
    terminalCanvas.onRequestFocus = { if (!readOnly) inputView.requestFocus() }
    terminalCanvas.onRequestKeyboard = { requestKeyboardFocus() }
    terminalCanvas.onPasteText = { text -> if (!readOnly) onPaste?.invoke(text) }
    terminalCanvas.onScrollRows = { delta ->
      if (terminalHandle != 0L) {
        GhosttyBridge.nativeScroll(terminalHandle, delta)
        renderSnapshot()
      }
    }
    terminalCanvas.onCellMetricsChanged = { emitResize() }
    terminalCanvas.selectionDelegate = object : TerminalSelectionDelegate {
      override fun selectWordAt(col: Int, row: Int): Boolean {
        if (terminalHandle == 0L) return false
        val selected = GhosttyBridge.nativeSelectWordAt(terminalHandle, col, row)
        if (selected) renderSnapshot()
        return selected
      }

      override fun extendSelection(anchorCol: Int, anchorRow: Int, col: Int, row: Int) {
        if (terminalHandle == 0L) return
        GhosttyBridge.nativeExtendSelection(terminalHandle, anchorCol, anchorRow, col, row)
        renderSnapshot()
      }

      override fun selectAll(): Boolean {
        if (terminalHandle == 0L) return false
        val selected = GhosttyBridge.nativeSelectAll(terminalHandle)
        if (selected) renderSnapshot()
        return selected
      }

      override fun clearSelection() {
        if (terminalHandle == 0L) return
        GhosttyBridge.nativeClearSelection(terminalHandle)
        renderSnapshot()
      }

      override fun selectionText(): String? =
        if (terminalHandle == 0L) null
        else GhosttyBridge.nativeGetSelectionText(terminalHandle)?.let { String(it, Charsets.UTF_8) }
    }

    configureInputView()
    canvasHost.addView(
      terminalCanvas,
      FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
      ),
    )
    canvasHost.addView(inputView, FrameLayout.LayoutParams(1, 1))
    addView(canvasHost, LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))

    accessoryScroll.addView(
      accessoryLeading,
      FrameLayout.LayoutParams(
        ViewGroup.LayoutParams.WRAP_CONTENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
      ),
    )
    accessoryBar.addView(accessoryScroll, LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1f))
    accessoryBar.addView(
      accessoryDivider,
      LayoutParams(max(1, (1 * density).toInt()), ViewGroup.LayoutParams.MATCH_PARENT).apply {
        marginStart = (4 * density).toInt()
        marginEnd = (4 * density).toInt()
        topMargin = (4 * density).toInt()
        bottomMargin = (4 * density).toInt()
      },
    )
    accessoryBar.addView(
      accessoryTrailing,
      LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.MATCH_PARENT),
    )
    addView(accessoryBar, LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, (42 * density).toInt()))

    ViewCompat.setOnApplyWindowInsetsListener(this) { _, insets ->
      applyBottomInsets(insets)
      insets
    }
    ViewCompat.setWindowInsetsAnimationCallback(
      this,
      object : WindowInsetsAnimationCompat.Callback(DISPATCH_MODE_CONTINUE_ON_SUBTREE) {
        override fun onProgress(
          insets: WindowInsetsCompat,
          runningAnimations: MutableList<WindowInsetsAnimationCompat>,
        ): WindowInsetsCompat {
          applyBottomInsets(insets)
          return insets
        }
      },
    )

    applyTheme()
  }

  private fun applyBottomInsets(insets: WindowInsetsCompat) {
    val ime = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
    val nav = insets.getInsets(WindowInsetsCompat.Type.navigationBars()).bottom
    val rawBottom = max(ime, nav)
    val bottom = if (isAttachedToWindow && height > 0 && rootView.height > 0) {
      val location = IntArray(2)
      getLocationInWindow(location)
      val distanceFromWindowBottom = max(0, rootView.height - (location[1] + height))
      max(0, rawBottom - distanceFromWindowBottom)
    } else {
      rawBottom
    }
    if (bottom != imeBottomInsetPx) {
      imeBottomInsetPx = bottom
      setPadding(paddingLeft, paddingTop, paddingRight, imeBottomInsetPx)
      post { emitResize() }
    }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    ViewCompat.requestApplyInsets(this)
    if (terminalHandle == 0L && measuredCols > 0 && measuredRows > 0) {
      createTerminal()
      renderSnapshot()
    }
    if (autoFocus && !readOnly) {
      post { requestKeyboardFocus() }
    }
  }

  override fun onDetachedFromWindow() {
    destroyTerminal()
    super.onDetachedFromWindow()
  }

  override fun onSizeChanged(width: Int, height: Int, oldWidth: Int, oldHeight: Int) {
    super.onSizeChanged(width, height, oldWidth, oldHeight)
    if (width != oldWidth || height != oldHeight) post { emitResize() }
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    super.onLayout(changed, left, top, right, bottom)
    emitResize()
  }

  fun writeOutput(data: String, reset: Boolean) {
    val output = streamedOutput ?: TerminalOutputBuffer()
    val bytes = data.toByteArray(Charsets.UTF_8)
    output.write(bytes, reset)
    streamedOutput = output
    unreadBytes = if (reset) bytes.size else unreadBytes + bytes.size
    if (reset) {
      recreateTerminal()
    } else if (terminalHandle != 0L) {
      unreadBytes = 0
      feedOutput(bytes)
      renderSnapshot()
    }
  }

  fun resetInputField() {
    clearingInput = true
    inputView.text?.clear()
    clearingInput = false
    val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
    imm?.restartInput(inputView)
  }

  fun dismissKeyboard() {
    inputView.clearFocus()
    hideKeyboard()
  }

  private fun configureInputView() {
    inputView.setSingleLine(true)
    inputView.setTextColor(Color.TRANSPARENT)
    inputView.setHintTextColor(Color.TRANSPARENT)
    inputView.setBackgroundColor(Color.TRANSPARENT)
    inputView.typeface = Typeface.MONOSPACE
    inputView.textSize = max(fontSize, 13f)
    inputView.alpha = 0.01f
    inputView.isFocusableInTouchMode = true
    inputView.imeOptions = EditorInfo.IME_ACTION_SEND or
      EditorInfo.IME_FLAG_NO_EXTRACT_UI or
      EditorInfo.IME_FLAG_NO_FULLSCREEN or
      EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
    inputView.inputType = InputType.TYPE_CLASS_TEXT or
      InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD or
      InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
    inputView.setPadding(0, 0, 0, 0)
    inputView.setOnEditorActionListener(
      TerminalEnterListener({ readOnly }) {
        onInput?.invoke("\r")
      },
    )
    val navigationKeys = TerminalNavigationKeyListener { onInput?.invoke(it) }
    inputView.setOnKeyListener { _, keyCode, event ->
      if (readOnly) return@setOnKeyListener true
      if (navigationKeys.onKey(inputView, keyCode, event)) return@setOnKeyListener true
      if (event.action != KeyEvent.ACTION_DOWN) return@setOnKeyListener false
      val ctrlOnly = event.hasModifiers(KeyEvent.META_CTRL_ON)
      when {
        keyCode == KeyEvent.KEYCODE_DEL -> {
          sentText.removeCodePoints(1)
          onInput?.invoke("\u007F")
          true
        }
        event.hasModifiers(KeyEvent.META_CTRL_ON or KeyEvent.META_SHIFT_ON) && keyCode == KeyEvent.KEYCODE_V -> {
          val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
          val text = cm?.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)
            ?.coerceToText(context)?.toString()
          if (!text.isNullOrEmpty()) onPaste?.invoke(text)
          true
        }
        event.isCtrlPressed && keyCode in KeyEvent.KEYCODE_A..KeyEvent.KEYCODE_Z -> {
          onInput?.invoke((keyCode - KeyEvent.KEYCODE_A + 1).toChar().toString())
          true
        }
        ctrlOnly && keyCode == KeyEvent.KEYCODE_SLASH -> {
          onInput?.invoke("\u001F")
          true
        }
        ctrlOnly && keyCode in KeyEvent.KEYCODE_2..KeyEvent.KEYCODE_8 -> {
          val controls = "\u0000\u001B\u001C\u001D\u001E\u001F\u007F"
          onInput?.invoke(controls[keyCode - KeyEvent.KEYCODE_2].toString())
          true
        }
        else -> false
      }
    }
    inputView.addTextChangedListener(
      object : TextWatcher {
        override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) = Unit

        override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {
          if (readOnly || clearingInput || s == null || count <= 0) return
          val end = (start + count).coerceAtMost(s.length)
          if (start < end) {
            val insertedText = s.subSequence(start, end).toString()
            sentText.append(insertedText)
            onInput?.invoke(insertedText)
          }
        }

        override fun afterTextChanged(editable: Editable?) {
          if (clearingInput || editable.isNullOrEmpty()) return
          clearingInput = true
          editable.clear()
          clearingInput = false
        }
      },
    )
  }

  // Rebuilding would drop a screen reader's focus from the key it just tapped, so a change that only
  // turns keys on or off restyles the keys in place.
  private fun updateActiveKeys(): Boolean {
    if (readOnly || accessoryLayout == null) return false
    val items = try {
      JSONArray(accessoryJson)
    } catch (_: Exception) {
      return false
    }
    if (accessoryLayoutOf(items) != accessoryLayout) return false
    for (i in 0 until items.length()) {
      val item = items.optJSONObject(i) ?: continue
      accessoryKeys[item.optString("key")]?.let { styleAccessoryKey(it, item.optBoolean("active", false)) }
    }
    return true
  }

  private fun accessoryLayoutOf(items: JSONArray): String =
    (0 until items.length()).joinToString(prefix = appearanceScheme) { index ->
      val item = items.optJSONObject(index) ?: return@joinToString ""
      JSONObject(item.toString()).apply { remove("active") }.toString()
    }

  private fun styleAccessoryKey(button: View, active: Boolean) {
    val dark = appearanceScheme != "light"
    val keyBg = if (dark) 0xFF27272A.toInt() else 0xFFFFFFFF.toInt()
    val activeBg = if (dark) 0xFF346BF1.toInt() else 0xFF1B4ED8.toInt()
    val keyText = if (dark) 0xFFF4F4F5.toInt() else 0xFF18181B.toInt()
    val tint = if (active) 0xFFFFFFFF.toInt() else keyText
    when (button) {
      is ImageView -> button.drawable?.setTint(tint)
      is TextView -> button.setTextColor(tint)
    }
    button.background = GradientDrawable().apply {
      setColor(if (active) activeBg else keyBg)
      cornerRadius = 6f * density
    }
    if (button.isSelected != active) button.isSelected = active
  }

  private fun rebuildAccessoryBar() {
    if (updateActiveKeys()) return
    accessoryLayout = null
    accessoryKeys.clear()
    accessoryLeading.removeAllViews()
    accessoryTrailing.removeAllViews()
    val raw = accessoryJson.trim()
    if (raw.isEmpty() || readOnly) {
      accessoryBar.visibility = View.GONE
      post { emitResize() }
      return
    }
    val items = try {
      JSONArray(raw)
    } catch (_: Exception) {
      accessoryBar.visibility = View.GONE
      return
    }
    if (items.length() == 0) {
      accessoryBar.visibility = View.GONE
      post { emitResize() }
      return
    }
    val dark = appearanceScheme != "light"
    val barBg = if (dark) 0xFF18181B.toInt() else 0xFFF4F4F5.toInt()
    val dividerColor = if (dark) 0xFF3F3F46.toInt() else 0xFFD4D4D8.toInt()
    accessoryBar.setBackgroundColor(barBg)
    accessoryDivider.setBackgroundColor(dividerColor)
    val padH = (6 * density).toInt()
    val padV = (4 * density).toInt()
    accessoryBar.setPadding(padH, padV, padH, padV)

    for (i in 0 until items.length()) {
      val obj = items.optJSONObject(i) ?: continue
      val key = obj.optString("key")
      if (key.isEmpty()) continue
      val active = obj.optBoolean("active", false)
      val trailing = obj.optBoolean("trailing", false)
      val systemImage = obj.optString("systemImage")
      val label = obj.optString("label").ifEmpty { symbolLabel(systemImage, key) }
      val accessibility = obj.optString("accessibilityLabel").ifEmpty { label }
      val iconId = keyIcon(systemImage, key)?.let { context.resources.getIdentifier(it, "drawable", context.packageName) } ?: 0
      val button: View = if (iconId != 0) {
        ImageView(context).apply {
          setImageDrawable(context.getDrawable(iconId)?.mutate())
          scaleType = ImageView.ScaleType.CENTER_INSIDE
          val pad = (5 * density).toInt()
          setPadding(pad, pad, pad, pad)
          minimumWidth = (34 * density).toInt()
        }
      } else {
        TextView(context).apply {
          text = label
          setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
          typeface = Typeface.MONOSPACE
          gravity = Gravity.CENTER
          val hPad = (10 * density).toInt()
          val vPad = (5 * density).toInt()
          setPadding(hPad, vPad, hPad, vPad)
          minWidth = (34 * density).toInt()
        }
      }
      button.contentDescription = accessibility
      styleAccessoryKey(button, active)
      accessoryKeys[key] = button
      button.setOnClickListener {
        it.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
        onAccessoryAction?.invoke(key)
      }
      val lp = LayoutParams(
        ViewGroup.LayoutParams.WRAP_CONTENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
      ).apply {
        marginStart = (3 * density).toInt()
        marginEnd = (3 * density).toInt()
      }
      if (trailing) accessoryTrailing.addView(button, lp) else accessoryLeading.addView(button, lp)
    }
    accessoryLayout = accessoryLayoutOf(items)
    accessoryDivider.visibility =
      if (accessoryLeading.childCount > 0 && accessoryTrailing.childCount > 0) View.VISIBLE else View.GONE
    updateAccessoryVisibility()
    post { emitResize() }
  }

  private fun updateAccessoryVisibility() {
    val hasItems = accessoryLeading.childCount > 0 || accessoryTrailing.childCount > 0
    accessoryBar.visibility = if (hasItems && !readOnly) View.VISIBLE else View.GONE
  }

  // Arrow keys and the keyboard key draw the app's Pierre glyphs; other keys are words.
  private fun keyIcon(systemImage: String, key: String): String? = when {
    key == "up" || systemImage == "arrow.up" || systemImage == "chevron.up" -> "ic_pierre_arrow_up"
    key == "down" || systemImage == "arrow.down" || systemImage == "chevron.down" -> "ic_pierre_arrow_down"
    key == "left" || systemImage == "arrow.left" || systemImage == "chevron.left" -> "ic_pierre_arrow_left"
    key == "right" || systemImage == "arrow.right" || systemImage == "chevron.right" -> "ic_pierre_arrow_right"
    systemImage == "keyboard.chevron.compact.down" -> "ic_pierre_keyboard_dismiss"
    else -> null
  }

  private fun symbolLabel(systemImage: String, key: String): String = when (systemImage) {
    "arrow.right.to.line" -> "Tab"
    "doc.on.clipboard", "clipboard" -> "Paste"
    "return" -> "Enter"
    "escape" -> "Esc"
    else -> key.uppercase()
  }

  private fun emitResize() {
    if (width <= 0 || height <= 0 || terminalCanvas.width <= 0 || terminalCanvas.height <= 0) return
    val nextCols = (terminalCanvas.usableWidth() / terminalCanvas.cellWidthPx)
      .toInt()
      .coerceIn(2, 400)
    val nextRows = (terminalCanvas.usableHeight() / terminalCanvas.cellHeightPx)
      .toInt()
      .coerceIn(2, 200)
    if (nextCols != measuredCols || nextRows != measuredRows) {
      measuredCols = nextCols
      measuredRows = nextRows
      onResize?.invoke(measuredCols, measuredRows)
    }
    applyGrid()
  }

  private fun applyGrid() {
    if (measuredCols <= 0 || measuredRows <= 0) return
    val shared = sharedGrid.takeIf { it.size == 2 && it[0] > 0 && it[1] > 0 }
    val nextCols = shared?.get(0)?.coerceAtMost(measuredCols) ?: measuredCols
    val nextRows = shared?.get(1)?.coerceAtMost(measuredRows) ?: measuredRows
    val nextCellSize = terminalCanvas.cellWidthPx.toInt() to terminalCanvas.cellHeightPx.toInt()
    if (nextCols == cols && nextRows == rows && nextCellSize == cellSize && terminalHandle != 0L) {
      return
    }
    cols = nextCols
    rows = nextRows
    cellSize = nextCellSize
    val response = if (terminalHandle == 0L) {
      createTerminal()
      ByteArray(0)
    } else {
      GhosttyBridge.nativeResize(terminalHandle, cols, rows, cellSize.first, cellSize.second)
    }
    emitResponse(response)
    renderSnapshot()
  }

  private fun createTerminal() {
    if (terminalHandle != 0L || !isAttachedToWindow || cols <= 0 || rows <= 0) return
    terminalHandle = GhosttyBridge.nativeCreate(
      cols,
      rows,
      cellSize.first,
      cellSize.second,
      foregroundColorValue,
      backgroundColorValue,
      cursorColorValue,
      paletteColors,
    )
    val replay = streamedOutput?.data ?: return
    val readBytes = max(0, replay.size - unreadBytes)
    unreadBytes = 0
    // An earlier terminal already answered the queries in this part.
    if (readBytes > 0) GhosttyBridge.nativeFeed(terminalHandle, replay.copyOfRange(0, readBytes))
    feedOutput(replay.copyOfRange(readBytes, replay.size))
  }

  private fun recreateTerminal() {
    if (terminalHandle == 0L) return
    destroyTerminal()
    createTerminal()
    renderSnapshot()
  }

  private fun destroyTerminal() {
    if (terminalHandle == 0L) return
    GhosttyBridge.nativeDestroy(terminalHandle)
    terminalHandle = 0L
    terminalCanvas.resetSelectionState()
  }

  private fun feedOutput(data: ByteArray) {
    if (terminalHandle == 0L || data.isEmpty()) return
    emitResponse(GhosttyBridge.nativeFeed(terminalHandle, data))
    if (terminalCanvas.hasActiveSelection()) {
      GhosttyBridge.nativeClearSelection(terminalHandle)
      terminalCanvas.resetSelectionState()
    }
  }

  private fun renderSnapshot() {
    if (terminalHandle == 0L) return
    TerminalFrame.decode(GhosttyBridge.nativeSnapshot(terminalHandle))?.let(terminalCanvas::setFrame)
  }

  private fun emitResponse(response: ByteArray) {
    if (!readOnly && response.isNotEmpty()) {
      onInput?.invoke(String(response, Charsets.UTF_8))
    }
  }

  private fun requestKeyboardFocus() {
    if (readOnly) return
    inputView.requestFocus()
    val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
    imm?.showSoftInput(inputView, InputMethodManager.SHOW_IMPLICIT)
  }

  private fun hideKeyboard() {
    val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
    imm?.hideSoftInputFromWindow(windowToken, 0)
  }

  internal fun reapplyBackground() {
    setBackgroundColor(backgroundColorValue)
  }

  private fun applyTheme() {
    setBackgroundColor(backgroundColorValue)
    canvasHost.setBackgroundColor(backgroundColorValue)
    terminalCanvas.setBackgroundColor(backgroundColorValue)
    if (terminalHandle != 0L) {
      GhosttyBridge.nativeSetTheme(
        terminalHandle,
        foregroundColorValue,
        backgroundColorValue,
        cursorColorValue,
        paletteColors,
      )
      renderSnapshot()
    }
  }

  private fun parseThemeConfig(config: String) {
    val palette = sortedMapOf<Int, Int>()
    for (line in config.lineSequence()) {
      val parts = line.split('=', limit = 2)
      if (parts.size != 2) continue
      val key = parts[0].trim()
      val value = parts[1].trim()
      when (key) {
        "foreground" -> foregroundColorValue = parseColor(value, foregroundColorValue)
        "background" -> backgroundColorValue = parseColor(value, backgroundColorValue)
        "cursor-color" -> cursorColorValue = parseColor(value, cursorColorValue)
        "palette" -> {
          val paletteParts = value.split('=', limit = 2)
          val index = paletteParts.firstOrNull()?.trim()?.toIntOrNull() ?: continue
          val color = paletteParts.getOrNull(1)?.trim() ?: continue
          if (index in 0..255) palette[index] = parseColor(color, foregroundColorValue)
        }
      }
    }
    if (palette.isNotEmpty()) {
      val lastIndex = palette.lastKey()
      paletteColors = IntArray(lastIndex + 1) { index ->
        palette[index] ?: foregroundColorValue
      }
    }
  }

  private fun parseColor(value: String, fallback: Int): Int = try {
    val trimmed = value.trim()
    if (trimmed.length == 9 && trimmed.startsWith("#")) {
      Color.parseColor("#${trimmed.substring(7, 9)}${trimmed.substring(1, 7)}")
    } else {
      Color.parseColor(trimmed)
    }
  } catch (_: IllegalArgumentException) {
    fallback
  }
}
