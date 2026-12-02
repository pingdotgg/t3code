package com.margelo.nitro.app.t3uikit

import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Typeface
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.LayerDrawable
import android.os.Handler
import android.os.Looper
import android.text.Editable
import android.text.InputType
import android.text.TextWatcher
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.KeyEvent
import android.view.Menu
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.PopupMenu
import android.widget.TextView
import androidx.fragment.app.FragmentActivity
import com.google.android.material.bottomnavigation.BottomNavigationView
import com.google.android.material.bottomsheet.BottomSheetBehavior
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.bottomsheet.BottomSheetDragHandleView
import com.google.android.material.button.MaterialButton
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.snackbar.Snackbar
import com.margelo.nitro.core.ArrayBuffer
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.ActivityAttachment
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.HybridViewController
import com.margelo.nitro.renderer.HybridViewControllerSpec
import com.margelo.nitro.renderer.ListScrollActivity
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlin.coroutines.resume

class HybridT3UIKit : HybridT3UIKitSpec(), ActivityAttachment {
  init {
    AndroidHost.register(this)
    mainHandler.post {
      runCatching { AndroidHost.activity }.getOrNull()?.let { styleTabBar(it) }
    }
  }

  override fun onActivityAttached(activity: FragmentActivity) {
    mainHandler.post { styleTabBar(activity) }
  }

  override fun onActivityDetached() = Unit
  override fun dismiss() {
    mainHandler.post {
      val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return@post
      val focused = activity.currentFocus
      val token = focused?.windowToken ?: activity.window.decorView.windowToken
      val imm = activity.getSystemService(Context.INPUT_METHOD_SERVICE) as? InputMethodManager
      imm?.hideSoftInputFromWindow(token, 0)
      focused?.clearFocus()
    }
  }

  override fun presentSheet(
    content: HybridViewControllerSpec,
    title: String,
    searchPlaceholder: String,
    filters: Array<SheetFilter>,
    onSearchTextChanged: Callback<(text: String) -> Unit>,
    onFilterChanged: Callback<(id: String, on: Boolean) -> Unit>,
    onDismiss: Callback<() -> Unit>,
  ) {
    val controller = content as? HybridViewController ?: return
    mainHandler.post {
      val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return@post
      activeSheet?.dismiss()
      sheetFilters = filters.toList()
      sheetFilterCallback = onFilterChanged

      val density = activity.resources.displayMetrics.density
      val dp = { value: Int -> (value * density).toInt() }

      val dialog = object : BottomSheetDialog(activity) {
        override fun dispatchKeyEvent(event: KeyEvent): Boolean {
          if (handleHardwareKeyEvent(event)) return true
          return super.dispatchKeyEvent(event)
        }
      }
      val root = LinearLayout(activity).apply {
        orientation = LinearLayout.VERTICAL
        layoutParams = ViewGroup.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.MATCH_PARENT,
        )
      }

      val handle = BottomSheetDragHandleView(activity)
      root.addView(
        handle,
        LinearLayout.LayoutParams(
          ViewGroup.LayoutParams.WRAP_CONTENT,
          ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { gravity = Gravity.CENTER_HORIZONTAL },
      )

      val header = LinearLayout(activity).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        setPadding(dp(16), dp(4), dp(12), dp(8))
      }
      val titleView = TextView(activity).apply {
        text = title
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
        setTypeface(typeface, Typeface.BOLD)
      }
      header.addView(
        titleView,
        LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f),
      )

      val filterButton = MaterialButton(
        activity,
        null,
        com.google.android.material.R.attr.materialButtonOutlinedStyle,
      ).apply {
        text = "Filter"
        visibility = if (sheetFilters.isEmpty()) View.GONE else View.VISIBLE
        setOnClickListener { anchor ->
          val popup = PopupMenu(activity, anchor)
          sheetFilters.forEachIndexed { idx, filter ->
            val item = popup.menu.add(Menu.NONE, idx, idx, filter.title)
            item.isCheckable = true
            item.isChecked = filter.on
          }
          popup.setOnMenuItemClickListener { item ->
            val filter = sheetFilters.getOrNull(item.itemId) ?: return@setOnMenuItemClickListener false
            sheetFilterCallback?.callAndForget(filter.id, !filter.on)
            true
          }
          popup.show()
        }
      }
      sheetFilterButton = filterButton
      header.addView(filterButton)
      root.addView(
        header,
        LinearLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.WRAP_CONTENT,
        ),
      )

      if (searchPlaceholder.isNotEmpty()) {
        val search = EditText(activity).apply {
          hint = searchPlaceholder
          isSingleLine = true
          setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
          setPadding(dp(12), dp(10), dp(12), dp(10))
          addTextChangedListener(
            object : TextWatcher {
              override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
              override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
              override fun afterTextChanged(s: Editable?) {
                onSearchTextChanged.callAndForget(s?.toString() ?: "")
              }
            },
          )
        }
        root.addView(
          search,
          LinearLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.WRAP_CONTENT,
          ).apply { setMargins(dp(16), 0, dp(16), dp(8)) },
        )
      }

      val contentView = controller.rootState.view
      (contentView.parent as? ViewGroup)?.removeView(contentView)
      val host = FrameLayout(activity)
      host.addView(
        contentView,
        FrameLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.MATCH_PARENT,
        ),
      )
      root.addView(
        host,
        LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f),
      )

      dialog.setContentView(root)
      dialog.setOnShowListener {
        val sheet = dialog.findViewById<View>(com.google.android.material.R.id.design_bottom_sheet)
        if (sheet != null) {
          val maxHeight = (activity.window.decorView.height * 0.85).toInt()
          sheet.layoutParams.height = maxHeight
          sheet.requestLayout()
          dialog.behavior.peekHeight = maxHeight
          dialog.behavior.state = BottomSheetBehavior.STATE_EXPANDED
          dialog.behavior.skipCollapsed = true
        }
      }
      dialog.setOnDismissListener {
        (contentView.parent as? ViewGroup)?.removeView(contentView)
        if (activeSheet === dialog) {
          activeSheet = null
          sheetFilterButton = null
          sheetFilterCallback = null
        }
        onDismiss.callAndForget()
      }
      activeSheet = dialog
      dialog.show()
    }
  }

  override fun setSheetFilters(filters: Array<SheetFilter>) {
    mainHandler.post {
      sheetFilters = filters.toList()
      sheetFilterButton?.visibility = if (sheetFilters.isEmpty()) View.GONE else View.VISIBLE
    }
  }

  override fun dismissSheet() {
    mainHandler.post {
      activeSheet?.dismiss()
      activeSheet = null
    }
  }

  override fun installComposeTab(
    title: String,
    systemImage: String,
    selectedSystemImages: Array<String>,
    onPress: Callback<() -> Unit>,
  ) {
    composeTabCallback = onPress
  }

  override fun setAlertButtonTitles(cancel: String, ok: String) {
    cancelTitle = cancel
    okTitle = ok
  }

  override fun setComposeTabHidden(hidden: Boolean) {
    tabBarHidden = hidden
    mainHandler.post {
      val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return@post
      applyTabBarVisibilityAndTheme(activity)
    }
  }

  override fun chooseOption(title: String, options: Array<ChoiceOption>): Promise<Double> =
    Promise.async {
      suspendCancellableCoroutine { cont ->
        mainHandler.post {
          val activity = runCatching { AndroidHost.activity }.getOrNull()
          if (activity == null) {
            if (cont.isActive) cont.resume(-1.0)
            return@post
          }
          var resolved = false
          val labels = options.map { it.title }.toTypedArray()
          val checked = options.indexOfFirst { it.selected }
          val builder = MaterialAlertDialogBuilder(activity)
            .setTitle(title)
            .setSingleChoiceItems(labels, checked) { dialog, which ->
              resolved = true
              dialog.dismiss()
              if (cont.isActive) cont.resume(which.toDouble())
            }
            .setNegativeButton(cancelTitle) { dialog, _ ->
              dialog.dismiss()
            }
            .setOnDismissListener {
              if (!resolved && cont.isActive) cont.resume(-1.0)
            }
          val dialog = builder.show()
          cont.invokeOnCancellation { mainHandler.post { dialog.dismiss() } }
        }
      }
    }

  override fun cameraPermission(): String = "restricted"

  override fun requestCameraPermission(): Promise<Boolean> = Promise.resolved(false)

  override fun alert(title: String, message: String, buttons: Array<AlertButton>): Promise<Double> =
    Promise.async {
      suspendCancellableCoroutine { cont ->
        mainHandler.post {
          val activity = runCatching { AndroidHost.activity }.getOrNull()
          if (activity == null) {
            if (cont.isActive) cont.resume(-1.0)
            return@post
          }
          var resolved = false
          val builder = MaterialAlertDialogBuilder(activity).setTitle(title)
          if (message.isNotEmpty()) builder.setMessage(message)
          if (buttons.isEmpty()) {
            builder.setPositiveButton(okTitle) { _, _ ->
              resolved = true
              if (cont.isActive) cont.resume(0.0)
            }
          } else if (buttons.size <= 3) {
            buttons.forEachIndexed { index, button ->
              val listener = android.content.DialogInterface.OnClickListener { _, _ ->
                resolved = true
                if (cont.isActive) cont.resume(index.toDouble())
              }
              when {
                button.style == "cancel" -> builder.setNegativeButton(button.title, listener)
                index == buttons.lastIndex -> builder.setPositiveButton(button.title, listener)
                else -> builder.setNeutralButton(button.title, listener)
              }
            }
          } else {
            val labels = buttons.map { it.title }.toTypedArray()
            builder.setItems(labels) { _, which ->
              resolved = true
              if (cont.isActive) cont.resume(which.toDouble())
            }
          }
          builder.setOnDismissListener {
            if (!resolved && cont.isActive) cont.resume(-1.0)
          }
          val dialog = builder.show()
          cont.invokeOnCancellation { mainHandler.post { dialog.dismiss() } }
        }
      }
    }

  override fun confirm(
    title: String,
    message: String,
    actionTitle: String,
    destructive: Boolean,
  ): Promise<Boolean> =
    Promise.async {
      suspendCancellableCoroutine { cont ->
        mainHandler.post {
          val activity = runCatching { AndroidHost.activity }.getOrNull()
          if (activity == null) {
            if (cont.isActive) cont.resume(false)
            return@post
          }
          var resolved = false
          val builder = MaterialAlertDialogBuilder(activity)
            .setTitle(title)
            .setPositiveButton(actionTitle) { _, _ ->
              resolved = true
              if (cont.isActive) cont.resume(true)
            }
            .setNegativeButton(cancelTitle) { _, _ ->
              resolved = true
              if (cont.isActive) cont.resume(false)
            }
            .setOnDismissListener {
              if (!resolved && cont.isActive) cont.resume(false)
            }
          if (message.isNotEmpty()) builder.setMessage(message)
          val dialog = builder.show()
          cont.invokeOnCancellation { mainHandler.post { dialog.dismiss() } }
        }
      }
    }

  override fun shareURL(url: String) {
    mainHandler.post {
      val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return@post
      val intent = Intent(Intent.ACTION_SEND).apply {
        type = "text/plain"
        putExtra(Intent.EXTRA_TEXT, url)
      }
      activity.startActivity(Intent.createChooser(intent, null))
    }
  }

  override fun shareFile(base64: String, fileName: String): Promise<Boolean> =
    Promise.resolved(false)

  override fun prompt(title: String, initialValue: String, confirmTitle: String): Promise<String?> =
    Promise.async {
      suspendCancellableCoroutine { cont ->
        mainHandler.post {
          val activity = runCatching { AndroidHost.activity }.getOrNull()
          if (activity == null) {
            if (cont.isActive) cont.resume(null)
            return@post
          }
          var resolved = false
          val pad = (20 * activity.resources.displayMetrics.density).toInt()
          val input = EditText(activity).apply {
            setText(initialValue)
            setSelection(initialValue.length)
            isSingleLine = true
          }
          val wrapper = FrameLayout(activity).apply {
            setPadding(pad, pad / 2, pad, 0)
            addView(input)
          }
          val dialog = MaterialAlertDialogBuilder(activity)
            .setTitle(title)
            .setView(wrapper)
            .setPositiveButton(confirmTitle) { _, _ ->
              resolved = true
              if (cont.isActive) cont.resume(input.text?.toString() ?: "")
            }
            .setNegativeButton(cancelTitle) { _, _ ->
              resolved = true
              if (cont.isActive) cont.resume(null)
            }
            .setOnDismissListener {
              if (!resolved && cont.isActive) cont.resume(null)
            }
            .show()
          cont.invokeOnCancellation { mainHandler.post { dialog.dismiss() } }
        }
      }
    }

  override fun promptSecrets(
    title: String,
    message: String,
    fields: Array<SecretPromptField>,
    confirmTitle: String,
  ): Promise<Array<String>?> =
    Promise.async {
      suspendCancellableCoroutine { cont ->
        mainHandler.post {
          val activity = runCatching { AndroidHost.activity }.getOrNull()
          if (activity == null) {
            if (cont.isActive) cont.resume(null)
            return@post
          }
          var resolved = false
          val density = activity.resources.displayMetrics.density
          val pad = (20 * density).toInt()
          val container = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad / 2, pad, 0)
          }
          val inputs = fields.map { field ->
            EditText(activity).apply {
              hint = field.placeholder.ifEmpty { field.label }
              isSingleLine = true
              inputType = if (field.secure) {
                InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
              } else {
                InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
              }
              container.addView(this)
            }
          }
          val builder = MaterialAlertDialogBuilder(activity)
            .setTitle(title)
            .setView(container)
            .setPositiveButton(confirmTitle) { _, _ ->
              resolved = true
              val values = inputs.map { it.text?.toString() ?: "" }.toTypedArray()
              if (cont.isActive) cont.resume(values)
            }
            .setNegativeButton(cancelTitle) { _, _ ->
              resolved = true
              if (cont.isActive) cont.resume(null)
            }
            .setOnDismissListener {
              if (!resolved && cont.isActive) cont.resume(null)
            }
          if (message.isNotEmpty()) builder.setMessage(message)
          val dialog = builder.show()
          cont.invokeOnCancellation { mainHandler.post { dialog.dismiss() } }
        }
      }
    }

  override fun pickDate(
    title: String,
    confirmTitle: String,
    initialIso: String,
    minimumIso: String,
  ): Promise<String?> = Promise.resolved(null)

  override fun showToast(
    message: String,
    actionTitle: String,
    onAction: Callback<() -> Unit>,
    onDismiss: Callback<() -> Unit>,
  ) {
    mainHandler.post {
      val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return@post
      val root = activity.findViewById<View>(android.R.id.content) ?: return@post
      activeSnackbar?.dismiss()
      val snackbar = Snackbar.make(root, message, Snackbar.LENGTH_LONG)
      if (actionTitle.isNotEmpty()) {
        snackbar.setAction(actionTitle) { onAction.callAndForget() }
      }
      snackbar.addCallback(
        object : Snackbar.Callback() {
          override fun onDismissed(transientBottomBar: Snackbar?, event: Int) {
            if (activeSnackbar === transientBottomBar) activeSnackbar = null
            onDismiss.callAndForget()
          }
        },
      )
      activeSnackbar = snackbar
      snackbar.show()
    }
  }

  override fun hideToast() {
    mainHandler.post {
      activeSnackbar?.dismiss()
      activeSnackbar = null
    }
  }

  override fun pickMedia(options: AttachmentPickerOptions): Promise<AttachmentPickResult> =
    Promise.resolved(AttachmentPickResult(arrayOf(), arrayOf()))

  override fun pickDocuments(options: AttachmentPickerOptions): Promise<AttachmentPickResult> =
    Promise.resolved(AttachmentPickResult(arrayOf(), arrayOf()))

  override fun importAttachmentFiles(
    fileURLs: Array<String>,
    options: AttachmentPickerOptions,
  ): Promise<AttachmentPickResult> = Promise.resolved(AttachmentPickResult(arrayOf(), fileURLs))

  override fun previewCacheFiles(paths: Array<String>, names: Array<String>, index: Double) = Unit

  override fun impactHaptic() {
    mainHandler.post {
      val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return@post
      activity.window.decorView.performHapticFeedback(HapticFeedbackConstants.CONTEXT_CLICK)
    }
  }

  override fun isHitchRecording(): Boolean = false

  override fun setHitchRecording(enabled: Boolean) = Unit

  override fun hitchReport(): String = "Use adb shell dumpsys gfxinfo framestats on Android."

  override fun clearHitches() = Unit

  override fun rasterizeSvg(svg: String, pixelSize: Double): Promise<ArrayBuffer> =
    Promise.rejected(UnsupportedOperationException("SVG rasterizing is iOS-only in the trial"))

  override fun setFocusedTextSelection(start: Double, end: Double) {
    mainHandler.post {
      val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return@post
      val edit = activity.currentFocus as? EditText ?: return@post
      val len = edit.text?.length ?: 0
      edit.setSelection(start.toInt().coerceIn(0, len), end.toInt().coerceIn(0, len))
    }
  }

  override fun isListScrolling(): Boolean = ListScrollActivity.isScrolling

  override fun waitForScrollIdle(): Promise<Unit> {
    if (!ListScrollActivity.isScrolling) return Promise.resolved(Unit)
    return Promise.async {
      suspendCancellableCoroutine { cont ->
        mainHandler.post {
          ListScrollActivity.whenIdle {
            if (cont.isActive) cont.resume(Unit)
          }
        }
      }
    }
  }

  override fun setHardwareKeyboardCommands(
    enabledCommands: Array<String>,
    onCommand: Callback<(command: String) -> Unit>?,
  ) {
    enabledHardwareCommands = enabledCommands.toSet()
    hardwareCommandCallback = onCommand
  }

  override fun showVoicePill(
    phase: String,
    label: String,
    statusLabel: String,
    elapsedText: String,
    retryable: Boolean,
    onCancel: Callback<() -> Unit>,
    onStop: Callback<() -> Unit>,
    onRetry: Callback<() -> Unit>,
  ) {
    mainHandler.post {
      val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return@post
      val decor = activity.window.decorView as? ViewGroup ?: return@post
      val density = activity.resources.displayMetrics.density
      val dp = { value: Int -> (value * density).toInt() }
      val dark =
        (activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
          Configuration.UI_MODE_NIGHT_YES
      val bg = if (dark) 0xFF1C1C1E.toInt() else 0xFFFFFFFF.toInt()
      val fg = if (dark) 0xFFFAFAFA.toInt() else 0xFF18181B.toInt()
      val muted = 0xFF71717A.toInt()
      val danger = 0xFFEF4444.toInt()

      val pill = voicePillView?.takeIf { it.parent === decor } ?: LinearLayout(activity).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        elevation = dp(6).toFloat()
        background = GradientDrawable().apply {
          setColor(bg)
          val radius = dp(18).toFloat()
          cornerRadii = floatArrayOf(radius, radius, 0f, 0f, 0f, 0f, radius, radius)
          setStroke(1, if (dark) 0xFF2C2C2E.toInt() else 0xFFE4E4E7.toInt())
        }
        val params = FrameLayout.LayoutParams(
          ViewGroup.LayoutParams.WRAP_CONTENT,
          dp(36),
          Gravity.END or Gravity.BOTTOM,
        ).apply {
          bottomMargin = dp(88)
        }
        decor.addView(this, params)
        voicePillView = this
      }

      pill.removeAllViews()
      pill.setPadding(dp(10), 0, dp(8), 0)
      val isRecording = phase == "recording"
      val isError = phase == "error"

      val cancelBtn = TextView(activity).apply {
        text = "✕"
        setTextColor(muted)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
        setPadding(dp(4), dp(4), dp(6), dp(4))
        setOnClickListener { onCancel.callAndForget() }
      }
      pill.addView(cancelBtn)

      val titleView = TextView(activity).apply {
        text = if (isError) statusLabel else if (isRecording) "$label · $elapsedText" else statusLabel
        setTextColor(if (isError) danger else fg)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
        maxWidth = dp(180)
        isSingleLine = true
      }
      pill.addView(titleView)

      if (isRecording) {
        val stopBtn = TextView(activity).apply {
          text = "✓"
          setTextColor(fg)
          setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
          setPadding(dp(8), dp(4), dp(4), dp(4))
          setOnClickListener { onStop.callAndForget() }
        }
        pill.addView(stopBtn)
      } else if (isError && retryable) {
        val retryBtn = TextView(activity).apply {
          text = "↻"
          setTextColor(fg)
          setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f)
          setPadding(dp(8), dp(4), dp(4), dp(4))
          setOnClickListener { onRetry.callAndForget() }
        }
        pill.addView(retryBtn)
      }
    }
  }

  override fun hideVoicePill() {
    mainHandler.post {
      val pill = voicePillView ?: return@post
      voicePillView = null
      (pill.parent as? ViewGroup)?.removeView(pill)
    }
  }

  override fun setAndroidNavigationStyle(style: String) {
    androidNavStyle = if (style == "one-ui") "one-ui" else "material"
    mainHandler.post {
      val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return@post
      applyTabBarVisibilityAndTheme(activity)
    }
  }

  companion object : HybridT3UIKitSpec.Companion {
    private val mainHandler = Handler(Looper.getMainLooper())
    private var cancelTitle = "Cancel"
    private var okTitle = "OK"
    private var tabBarHidden = false
    private var androidNavStyle = "material"
    private var activeSnackbar: Snackbar? = null
    private var activeSheet: BottomSheetDialog? = null
    private var voicePillView: LinearLayout? = null
    private var enabledHardwareCommands: Set<String> = emptySet()
    private var hardwareCommandCallback: Callback<(command: String) -> Unit>? = null
    private var sheetFilters: List<SheetFilter> = emptyList()
    private var sheetFilterButton: MaterialButton? = null
    private var sheetFilterCallback: Callback<(id: String, on: Boolean) -> Unit>? = null
    var composeTabCallback: Callback<() -> Unit>? = null
      private set

    fun handleHardwareKeyEvent(event: KeyEvent): Boolean {
      if (event.action != KeyEvent.ACTION_DOWN || event.repeatCount != 0) return false
      val callback = hardwareCommandCallback ?: return false
      if (enabledHardwareCommands.isEmpty()) return false
      val command = hardwareCommandFor(event) ?: return false
      if (!enabledHardwareCommands.contains(command)) return false
      callback.callAndForget(command)
      return true
    }

    private fun hardwareCommandFor(event: KeyEvent): String? {
      if (!event.isCtrlPressed && !event.isMetaPressed && !event.isAltPressed && !event.isShiftPressed) {
        return when (event.keyCode) {
          KeyEvent.KEYCODE_DPAD_DOWN -> "paletteNext"
          KeyEvent.KEYCODE_DPAD_UP -> "palettePrevious"
          KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> "paletteSubmit"
          KeyEvent.KEYCODE_ESCAPE -> "paletteDismiss"
          else -> null
        }
      }
      val primaryMod = (event.isCtrlPressed || event.isMetaPressed) && !event.isAltPressed
      if (!primaryMod) return null
      if (event.isShiftPressed) {
        return when (event.keyCode) {
          KeyEvent.KEYCODE_F -> "files"
          KeyEvent.KEYCODE_T -> "terminal"
          KeyEvent.KEYCODE_R -> "review"
          KeyEvent.KEYCODE_C -> "copyThreadReference"
          KeyEvent.KEYCODE_H -> "cycleHost"
          else -> null
        }
      }
      return when (event.keyCode) {
        KeyEvent.KEYCODE_K -> "commandPalette"
        KeyEvent.KEYCODE_N -> "newTask"
        KeyEvent.KEYCODE_F -> "focusSearch"
        KeyEvent.KEYCODE_LEFT_BRACKET -> "back"
        KeyEvent.KEYCODE_BACKSLASH -> "toggleSidebar"
        in KeyEvent.KEYCODE_1..KeyEvent.KEYCODE_9 ->
          "thread.jump.${event.keyCode - KeyEvent.KEYCODE_1 + 1}"
        else -> null
      }
    }

    internal fun styleTabBar(activity: FragmentActivity) {
      applyTabBarVisibilityAndTheme(activity)
    }

    private fun findBottomNav(root: View): BottomNavigationView? {
      if (root is BottomNavigationView) return root
      if (root is ViewGroup) {
        for (i in 0 until root.childCount) {
          val found = findBottomNav(root.getChildAt(i))
          if (found != null) return found
        }
      }
      return null
    }

    private fun applyTabBarVisibilityAndTheme(activity: FragmentActivity) {
      val bar = findBottomNav(activity.window.decorView) ?: return
      val desiredVis = if (tabBarHidden) View.GONE else View.VISIBLE
      if (bar.visibility != desiredVis) {
        bar.visibility = desiredVis
      }
      val density = activity.resources.displayMetrics.density
      val dp = { value: Int -> (value * density).toInt() }
      val dark =
        (activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
          Configuration.UI_MODE_NIGHT_YES
      val surface = if (dark) 0xFF0B0B0B.toInt() else 0xFFFFFFFF.toInt()
      val floatingSurface = if (dark) 0xFF18181B.toInt() else 0xFFFFFFFF.toInt()
      val divider = if (dark) 0xFF27272A.toInt() else 0xFFE4E4E7.toInt()
      val activePill = if (dark) 0xFF27272A.toInt() else 0xFFF4F4F5.toInt()
      val activeTint = if (dark) 0xFFFAFAFA.toInt() else 0xFF18181B.toInt()
      val inactiveTint = 0xFF71717A.toInt()

      val lp = bar.layoutParams as? ViewGroup.MarginLayoutParams
      if (androidNavStyle == "one-ui") {
        val pill = GradientDrawable().apply {
          shape = GradientDrawable.RECTANGLE
          cornerRadius = dp(28).toFloat()
          setColor(floatingSurface)
          setStroke(dp(1), divider)
        }
        bar.background = pill
        bar.elevation = dp(6).toFloat()
        bar.clipToOutline = true
        if (lp != null) {
          lp.setMargins(dp(16), 0, dp(16), dp(10))
          bar.layoutParams = lp
        }
      } else {
        val hairline = LayerDrawable(arrayOf(ColorDrawable(divider), ColorDrawable(surface))).apply {
          setLayerInset(1, 0, 1, 0, 0)
        }
        bar.background = hairline
        bar.elevation = 0f
        bar.clipToOutline = false
        if (lp != null) {
          lp.setMargins(0, 0, 0, 0)
          bar.layoutParams = lp
        }
      }
      bar.itemActiveIndicatorColor = ColorStateList.valueOf(activePill)
      val states = arrayOf(
        intArrayOf(android.R.attr.state_checked),
        intArrayOf(-android.R.attr.state_checked),
      )
      val colors = ColorStateList(states, intArrayOf(activeTint, inactiveTint))
      bar.itemIconTintList = colors
      bar.itemTextColor = colors
    }

    override fun constructor() = HybridT3UIKit()
  }
}
