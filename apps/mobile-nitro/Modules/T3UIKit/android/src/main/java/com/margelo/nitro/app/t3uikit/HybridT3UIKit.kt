package com.margelo.nitro.app.t3uikit

import android.Manifest
import android.animation.ValueAnimator
import android.annotation.SuppressLint
import android.content.ContentValues
import android.content.Context
import android.content.DialogInterface
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.content.res.Resources
import android.graphics.Rect
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.text.Editable
import android.text.InputType
import android.text.TextWatcher
import android.util.Base64
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.webkit.MimeTypeMap
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.fragment.app.FragmentActivity
import com.google.android.material.bottomsheet.BottomSheetBehavior
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.button.MaterialButton
import com.google.android.material.textfield.TextInputEditText
import com.google.android.material.textfield.TextInputLayout
import com.google.android.material.datepicker.CalendarConstraints
import com.google.android.material.datepicker.DateValidatorPointForward
import com.google.android.material.datepicker.MaterialDatePicker
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.shape.MaterialShapeDrawable
import com.google.android.material.snackbar.Snackbar
import com.google.android.material.timepicker.MaterialTimePicker
import com.google.android.material.timepicker.TimeFormat
import com.margelo.nitro.core.ArrayBuffer
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.navigation.AndroidNavigationChrome
import com.margelo.nitro.renderer.ActivityAttachment
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.HybridViewController
import com.margelo.nitro.renderer.HybridViewControllerSpec
import com.margelo.nitro.renderer.ListScrollActivity
import com.margelo.nitro.renderer.TextInputColors
import com.margelo.nitro.renderer.TextInputTheme
import com.t3tools.media.beginBackgroundDownload
import com.t3tools.media.endBackgroundDownload
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.nio.ByteBuffer
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.ZonedDateTime
import java.util.Locale
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlin.coroutines.resume
import kotlin.math.abs
import kotlin.math.max
import org.json.JSONObject

class HybridT3UIKit : HybridT3UIKitSpec(), ActivityAttachment {
  init {
    AndroidHost.register(this)
    mainHandler.post {
      runCatching { AndroidHost.activity }.getOrNull()?.let { activity ->
        styleTabBar(activity)
        AndroidHitchMonitor.attach(activity)
      }
    }
  }

  override fun onActivityAttached(activity: FragmentActivity) {
    mainHandler.post {
      styleTabBar(activity)
      AndroidHitchMonitor.attach(activity)
      // A recreated Activity holds the camera's result under the same key until it is re-registered.
      pendingCapture?.let { registerCapture(activity, it) }
    }
  }

  override fun onActivityDetached() {
    AndroidHitchMonitor.detach()
  }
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
    fitsContent: Boolean,
    onSearchTextChanged: Callback<(text: String) -> Unit>,
    onDismiss: Callback<() -> Unit>,
    onConfirm: Callback<() -> Unit>?,
  ) {
    val controller = content as? HybridViewController ?: return
    mainHandler.post {
      val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return@post
      dismissActiveSheet()

      val density = activity.resources.displayMetrics.density
      val dp = { value: Int -> (value * density).toInt() }
      // The React content paints the app theme, so the native header around it uses the same palette.
      val palette = AndroidNavigationChrome.paletteFor(activity)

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

      val confirm = onConfirm?.let { listener ->
        confirmButton(activity) {
          listener.callAndForget()
          dialog.dismiss()
        }
      }
      root.addView(
        AndroidNavigationChrome.sheetHeader(activity, title, confirm) { dialog.cancel() },
        AndroidNavigationChrome.sheetHeaderLayout(activity),
      )

      if (searchPlaceholder.isNotEmpty()) {
        // Material 3's search bar: a filled pill with a leading search icon and no underline.
        val search = EditText(activity).apply {
          hint = searchPlaceholder
          isSingleLine = true
          imeOptions = EditorInfo.IME_ACTION_SEARCH
          setTextSize(TypedValue.COMPLEX_UNIT_SP, 16f)
          setTextColor(palette.headerFg)
          setHintTextColor(palette.headerMuted)
          background = GradientDrawable().apply {
            cornerRadius = dp(28).toFloat()
            setColor(palette.subtleBg)
          }
          minHeight = dp(48)
          setPadding(dp(16), 0, dp(16), 0)
          val iconRes = activity.resources.getIdentifier("ic_t3_search", "drawable", activity.packageName)
          if (iconRes != 0) {
            val icon = activity.resources.getDrawable(iconRes, activity.theme)?.mutate()
            icon?.setTint(palette.headerMuted)
            icon?.setBounds(0, 0, dp(20), dp(20))
            setCompoundDrawablesRelative(icon, null, null, null)
            compoundDrawablePadding = dp(12)
          }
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
          ).apply { setMargins(dp(16), dp(4), dp(16), dp(12)) },
        )
      }

      val contentView = controller.rootState.view
      (contentView.parent as? ViewGroup)?.removeView(contentView)
      // BottomSheetBehavior hands drags to its first scrolling child only and takes the rest for
      // itself, so a second list (the model picker's, beside its provider rail) never scrolled.
      val host = object : FrameLayout(activity) {
        override fun dispatchTouchEvent(event: MotionEvent): Boolean {
          when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
              val lists = ArrayList<View>()
              collectScrollingChildren(this, lists)
              val touched = lists.firstOrNull { list ->
                val bounds = Rect()
                list.getGlobalVisibleRect(bounds) &&
                  bounds.contains(event.rawX.toInt(), event.rawY.toInt())
              }
              dialog.behavior.isDraggable = touched == null || touched === lists.first()
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> dialog.behavior.isDraggable = true
          }
          return super.dispatchTouchEvent(event)
        }
      }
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
          val maxHeight = AndroidNavigationChrome.fullSheetHeight(activity)
          sheet.layoutParams.height = maxHeight
          sheet.requestLayout()
          dialog.behavior.peekHeight = maxHeight
          dialog.behavior.state = BottomSheetBehavior.STATE_EXPANDED
          AndroidNavigationChrome.easeSheetDismissal(sheet, dialog.behavior)
          AndroidNavigationChrome.styleSheetSurface(sheet)
          if (fitsContent) SheetContentFit(sheet, dialog.behavior, maxHeight, maxHeight)
        }
      }
      dialog.setOnDismissListener {
        // A stale sheet can dismiss after a newer one has taken the content.
        if (contentView.parent === host) host.removeView(contentView)
        if (activeSheet === dialog) activeSheet = null
        onDismiss.callAndForget()
      }
      activeSheet = dialog
      dialog.show()
    }
  }

  // Material 3's outlined text field, which dialogs use for their inputs, in the theme's input colors.
  private fun outlinedField(activity: Context, excludeFromAutofill: Boolean = false): TextInputLayout {
    val style = com.google.android.material.R.attr.textInputOutlinedStyle
    val layout = TextInputLayout(activity, null, style)
    val edit =
      if (excludeFromAutofill) {
        // Newer Android can request autofill even with importantForAutofill=no.
        object : TextInputEditText(layout.context) {
          override fun getAutofillType(): Int = View.AUTOFILL_TYPE_NONE
        }
      } else {
        TextInputEditText(layout.context)
      }
    if (excludeFromAutofill) {
      layout.importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
      edit.importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
    }
    layout.addView(edit)
    val colors = TextInputTheme.colors ?: return layout
    val menu = T3MenuStyle.resolve(activity)
    layout.setBoxStrokeColorStateList(
      ColorStateList(
        arrayOf(intArrayOf(android.R.attr.state_focused), intArrayOf()),
        intArrayOf(colors.cursor, menu.border),
      ),
    )
    // setDefaultHintTextColor also replaces the focused hint color, so it goes first.
    layout.defaultHintTextColor = ColorStateList.valueOf(menu.muted)
    layout.hintTextColor = ColorStateList.valueOf(colors.cursor)
    layout.placeholderTextColor = ColorStateList.valueOf(colors.placeholder)
    // Material's setter calls EditText.getTextCursorDrawable, which API 26-28 lack.
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      layout.cursorColor = ColorStateList.valueOf(colors.cursor)
    }
    layout.setEndIconTintList(ColorStateList.valueOf(menu.muted))
    edit.setTextColor(colors.text)
    edit.highlightColor = colors.selection
    return layout
  }

  // Shows a Material dialog in the menu colors: the Activity's XML theme can't follow the runtime palette.
  private fun MaterialAlertDialogBuilder.showThemed(
    destructive: Set<Int> = emptySet(),
    beforeShow: (AlertDialog) -> Unit = {},
  ): AlertDialog {
    val style = T3MenuStyle.resolve(context)
    val dialog = create()
    // create() sets the surface's elevation, which would tint a fill matching the XML colorSurface.
    (background as? MaterialShapeDrawable)?.apply {
      fillColor = ColorStateList.valueOf(style.background)
      elevation = 0f
    }
    beforeShow(dialog)
    dialog.show()
    dialog.findViewById<TextView>(androidx.appcompat.R.id.alertTitle)?.setTextColor(style.foreground)
    dialog.findViewById<TextView>(android.R.id.message)?.setTextColor(style.muted)
    for (which in intArrayOf(DialogInterface.BUTTON_POSITIVE, DialogInterface.BUTTON_NEGATIVE, DialogInterface.BUTTON_NEUTRAL)) {
      val button = dialog.getButton(which) as? MaterialButton ?: continue
      val label = if (which in destructive) style.danger else style.accent
      val disabled = (label and 0x00FFFFFF) or (0x61 shl 24)
      button.setTextColor(
        ColorStateList(
          arrayOf(intArrayOf(-android.R.attr.state_enabled), intArrayOf()),
          intArrayOf(disabled, label),
        ),
      )
      button.rippleColor = ColorStateList.valueOf((label and 0x00FFFFFF) or (0x29 shl 24))
    }
    // List rows are added at layout, after show().
    dialog.listView?.setOnHierarchyChangeListener(
      object : ViewGroup.OnHierarchyChangeListener {
        override fun onChildViewAdded(parent: View, child: View) {
          val row = child as? TextView ?: return
          row.setTextColor(style.foreground)
          // A single-choice row's radio is its start drawable.
          row.compoundDrawableTintList = ColorStateList(
            arrayOf(intArrayOf(android.R.attr.state_checked), intArrayOf()),
            intArrayOf(style.accent, style.muted),
          )
        }

        override fun onChildViewRemoved(parent: View, child: View) {}
      },
    )
    return dialog
  }

  // apps/mobile's sheet confirm: a checkmark on a circle in the theme's prominent action color.
  private fun confirmButton(context: Context, onPress: () -> Unit): ImageButton {
    val isDark =
      (context.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
        Configuration.UI_MODE_NIGHT_YES
    val (bg, fg) = confirmColors
      ?: if (isDark) 0xFFF5F5F5.toInt() to 0xFF18181B.toInt() else 0xFF27272A.toInt() to 0xFFFAFAFA.toInt()
    return ImageButton(context).apply {
      background = GradientDrawable().apply {
        shape = GradientDrawable.OVAL
        setColor(bg)
      }
      scaleType = ImageView.ScaleType.CENTER_INSIDE
      contentDescription = context.getString(android.R.string.ok)
      val iconRes = context.resources.getIdentifier("ic_t3_check", "drawable", context.packageName)
      if (iconRes != 0) {
        setImageDrawable(
          context.resources.getDrawable(iconRes, context.theme)?.mutate()?.apply {
            setTint(fg)
          },
        )
      }
      setOnClickListener { onPress() }
    }
  }

  // In the order BottomSheetBehavior searches, so the first is the one it lets scroll.
  private fun collectScrollingChildren(view: View, into: MutableList<View>) {
    if (view.visibility != View.VISIBLE) return
    if (view.isNestedScrollingEnabled) {
      into.add(view)
      return
    }
    if (view is ViewGroup) {
      for (index in 0 until view.childCount) collectScrollingChildren(view.getChildAt(index), into)
    }
  }

  override fun dismissSheet() {
    mainHandler.post { dismissActiveSheet() }
  }

  // A sheet left open across an activity recreation (a theme change) has lost its window, and
  // dismissing it then throws.
  private fun dismissActiveSheet() {
    val sheet = activeSheet ?: return
    activeSheet = null
    runCatching { sheet.dismiss() }
  }

  override fun installComposeTab(
    title: String,
    systemImage: String,
    selectedSystemImages: Array<String>,
    onPress: Callback<() -> Unit>,
  ) {
    composeTabCallback = onPress
    AndroidNavigationChrome.setComposeAction(title) { onPress.callAndForget() }
  }

  override fun setAlertButtonTitles(cancel: String, ok: String) {
    cancelTitle = cancel
    okTitle = ok
  }

  override fun setComposeTabHidden(hidden: Boolean) {
    AndroidNavigationChrome.setTabBarHidden(hidden)
  }

  override fun setComposeFabShown(shown: Boolean) {
    AndroidNavigationChrome.setComposeFabShown(shown)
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
          val dialog = builder.showThemed()
          cont.invokeOnCancellation { mainHandler.post { dialog.dismiss() } }
        }
      }
    }

  override fun cameraPermission(): String {
    val context = AndroidHost.context
    if (!context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
      return "restricted"
    }
    if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
      PackageManager.PERMISSION_GRANTED
    ) {
      return "granted"
    }
    val prefs = context.getSharedPreferences(PERMS_PREFS, Context.MODE_PRIVATE)
    val askedBefore = prefs.getBoolean(KEY_ASKED_CAMERA, false)
    if (!askedBefore) return "undetermined"
    val activity = runCatching { AndroidHost.activity }.getOrNull()
    val canAskAgain = activity != null &&
      ActivityCompat.shouldShowRequestPermissionRationale(activity, Manifest.permission.CAMERA)
    return if (canAskAgain) "undetermined" else "denied"
  }

  override fun requestCameraPermission(): Promise<Boolean> =
    Promise.async {
      val context = AndroidHost.context
      if (!context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
        return@async false
      }
      if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
        PackageManager.PERMISSION_GRANTED
      ) {
        return@async true
      }
      suspendCancellableCoroutine { cont ->
        mainHandler.post {
          val activity = runCatching { AndroidHost.activity }.getOrNull()
          if (activity == null) {
            if (cont.isActive) cont.resume(false)
            return@post
          }
          context.getSharedPreferences(PERMS_PREFS, Context.MODE_PRIVATE)
            .edit().putBoolean(KEY_ASKED_CAMERA, true).apply()
          val key = "t3_uikit_camera_${requestSeq.incrementAndGet()}"
          val launcher = activity.activityResultRegistry.register(
            key,
            ActivityResultContracts.RequestPermission(),
          ) { granted ->
            if (cont.isActive) cont.resume(granted)
          }
          cont.invokeOnCancellation { mainHandler.post { launcher.unregister() } }
          launcher.launch(Manifest.permission.CAMERA)
        }
      }
    }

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
          val destructive = HashSet<Int>()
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
              val which = when {
                button.style == "cancel" -> DialogInterface.BUTTON_NEGATIVE
                index == buttons.lastIndex -> DialogInterface.BUTTON_POSITIVE
                // Buttons sharing a slot replace each other, so a second action takes the one left over.
                index == 1 && buttons[0].style != "cancel" ->
                  if (buttons.last().style == "cancel") DialogInterface.BUTTON_POSITIVE
                  else DialogInterface.BUTTON_NEGATIVE
                else -> DialogInterface.BUTTON_NEUTRAL
              }
              when (which) {
                DialogInterface.BUTTON_NEGATIVE -> builder.setNegativeButton(button.title, listener)
                DialogInterface.BUTTON_POSITIVE -> builder.setPositiveButton(button.title, listener)
                else -> builder.setNeutralButton(button.title, listener)
              }
              if (button.style == "destructive") destructive.add(which)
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
          val dialog = builder.showThemed(destructive)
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
          val dialog =
            builder.showThemed(if (destructive) setOf(DialogInterface.BUTTON_POSITIVE) else emptySet())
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
    Promise.async {
      val bytes = withContext(Dispatchers.IO) { Base64.decode(base64, Base64.DEFAULT) }
      val safeName = fileName.replace(Regex("[^A-Za-z0-9._-]"), "_").ifBlank { "shared-file" }
      val dir = File(AndroidHost.context.cacheDir, "t3code/shared").apply { mkdirs() }
      val file = File(dir, safeName)
      withContext(Dispatchers.IO) { file.writeBytes(bytes) }
      suspendCancellableCoroutine { cont ->
        mainHandler.post {
          val activity = runCatching { AndroidHost.activity }.getOrNull()
          if (activity == null) {
            if (cont.isActive) cont.resume(false)
            return@post
          }
          val ok = runCatching {
            val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
            val ext = safeName.substringAfterLast('.', "").lowercase(Locale.ROOT)
            val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "*/*"
            val intent = Intent(Intent.ACTION_SEND).apply {
              type = mime
              putExtra(Intent.EXTRA_STREAM, uri)
              putExtra(Intent.EXTRA_SUBJECT, safeName)
              addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            activity.startActivity(Intent.createChooser(intent, safeName))
            true
          }.getOrDefault(false)
          if (cont.isActive) cont.resume(ok)
        }
      }
    }

  override fun saveToMediaLibrary(
    url: String,
    mimeType: String,
    name: String,
    toastMessage: String,
  ): Promise<Unit> =
    Promise.async {
      if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
        error("Saving to the gallery needs Android 10 or later.")
      }
      val baseMime = mimeType.substringBefore(';').trim().lowercase(Locale.ROOT)
      val video = baseMime.startsWith("video/")
      val kind = if (video) "video" else "image"
      val context = AndroidHost.context
      withContext(Dispatchers.IO) {
        val resolver = context.contentResolver
        val safeName = name.substringAfterLast('/').ifBlank { if (video) "video.mp4" else "image.png" }
        val values = ContentValues().apply {
          put(MediaStore.MediaColumns.DISPLAY_NAME, safeName)
          put(MediaStore.MediaColumns.MIME_TYPE, baseMime)
          put(
            MediaStore.MediaColumns.RELATIVE_PATH,
            "${if (video) Environment.DIRECTORY_MOVIES else Environment.DIRECTORY_PICTURES}/T3 Code",
          )
          put(MediaStore.MediaColumns.IS_PENDING, 1)
        }
        val collection = if (video) {
          MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
        } else {
          MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
        }
        val target =
          resolver.insert(collection, values)
            ?: error("Could not create the $kind in the gallery.")
        // Before the connection opens: Android only accepts the job while the app is on screen.
        val download =
          if (video && url.startsWith("http")) beginBackgroundDownload(context, safeName) else 0
        runCatching {
          val parsed = Uri.parse(url)
          if (parsed.scheme == "http" || parsed.scheme == "https") {
            val connection = (URL(url).openConnection() as HttpURLConnection).apply {
              connectTimeout = 15_000
              readTimeout = 60_000
              instanceFollowRedirects = true
            }
            try {
              val status = connection.responseCode
              if (status !in 200..299) {
                error("Could not download the $kind ($status).")
              }
              connection.inputStream.use { from ->
                val output = resolver.openOutputStream(target) ?: error("Could not write the $kind.")
                output.use { from.copyTo(it) }
              }
            } finally {
              connection.disconnect()
            }
          } else {
            val input = resolver.openInputStream(parsed) ?: error("The $kind is no longer available.")
            input.use { from ->
              val output = resolver.openOutputStream(target) ?: error("Could not write the $kind.")
              output.use { from.copyTo(it) }
            }
          }
          resolver.update(
            target,
            ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) },
            null,
            null,
          )
        }.also { endBackgroundDownload(context, download) }.onFailure {
          resolver.delete(target, null, null)
          throw it
        }
      }
      if (toastMessage.isNotBlank()) {
        mainHandler.post {
          Toast.makeText(context, toastMessage, Toast.LENGTH_SHORT).show()
        }
      }
    }

  override fun prompt(
    title: String,
    message: String,
    placeholder: String,
    initialValue: String,
    confirmTitle: String,
  ): Promise<String?> =
    Promise.async {
      suspendCancellableCoroutine { cont ->
        mainHandler.post {
          val activity = runCatching { AndroidHost.activity }.getOrNull()
          if (activity == null) {
            if (cont.isActive) cont.resume(null)
            return@post
          }
          var resolved = false
          val pad = (24 * activity.resources.displayMetrics.density).toInt()
          val field = outlinedField(activity)
          if (placeholder.isNotEmpty()) field.hint = placeholder
          val input = field.editText!!.apply {
            setText(initialValue)
            setSelection(initialValue.length)
            isSingleLine = true
          }
          val wrapper = FrameLayout(activity).apply {
            setPadding(pad, pad / 3, pad, 0)
            addView(field)
          }
          val dialog = MaterialAlertDialogBuilder(activity)
            .setTitle(title)
            .apply { if (message.isNotEmpty()) setMessage(message) }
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
            // Material's input dialogs open ready to type.
            .showThemed { it.window?.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_VISIBLE) }
          input.requestFocus()
          cont.invokeOnCancellation { mainHandler.post { dialog.dismiss() } }
        }
      }
    }

  // Android has no color picker of its own, so ColorRow opens a sheet of swatches instead.
  override fun pickColor(
    title: String,
    color: String,
    onChange: Callback<(color: String) -> Unit>,
    onClose: Callback<() -> Unit>,
  ) {
    onClose.callAndForget()
  }

  private fun buildSecretPromptContent(
    activity: Context,
    fields: Array<SecretPromptField>,
  ): Pair<ScrollView, List<EditText>> {
    val density = activity.resources.displayMetrics.density
    val pad = (24 * density).toInt()
    val container = LinearLayout(activity).apply {
      orientation = LinearLayout.VERTICAL
      importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
      setPadding(pad, pad / 3, pad, 0)
    }
    val inputs = fields.mapIndexed { index, field ->
      val layout = outlinedField(activity, excludeFromAutofill = true)
      layout.hint = field.label.ifEmpty { field.placeholder }
      if (field.label.isNotEmpty() && field.placeholder.isNotEmpty()) {
        layout.placeholderText = field.placeholder
      }
      container.addView(
        layout,
        LinearLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.WRAP_CONTENT,
        ).apply { bottomMargin = (8 * density).toInt() },
      )
      val edit = layout.editText!!.apply {
        isSingleLine = true
        inputType = if (field.secure) {
          InputType.TYPE_CLASS_TEXT or
            InputType.TYPE_TEXT_VARIATION_PASSWORD or
            InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        } else {
          InputType.TYPE_CLASS_TEXT or
            InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD or
            InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        }
        // Password variations switch the typeface to monospace; keep the dialog font.
        typeface = Typeface.DEFAULT
        imeOptions = (
          if (index < fields.lastIndex) EditorInfo.IME_ACTION_NEXT
          else EditorInfo.IME_ACTION_DONE
        ) or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
      }
      // Attached after inputType so PasswordToggleEndIconDelegate sees the password transform.
      if (field.secure) layout.endIconMode = TextInputLayout.END_ICON_PASSWORD_TOGGLE
      edit
    }
    val scroll = ScrollView(activity).apply {
      importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
      addView(
        container,
        ViewGroup.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.WRAP_CONTENT,
        ),
      )
    }
    return scroll to inputs
  }

  private fun wireSecretPromptInputs(
    inputs: List<EditText>,
    canSubmit: () -> Boolean,
    firstMissingInput: () -> EditText?,
    onTextChanged: () -> Unit,
    onConfirm: () -> Unit,
  ) {
    val watcher = object : TextWatcher {
      override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
      override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
      override fun afterTextChanged(s: Editable?) {
        onTextChanged()
      }
    }
    inputs.forEachIndexed { index, input ->
      input.addTextChangedListener(watcher)
      input.setOnEditorActionListener { _, actionId, event ->
        val isEnter =
          event?.keyCode == KeyEvent.KEYCODE_ENTER ||
            event?.keyCode == KeyEvent.KEYCODE_NUMPAD_ENTER
        if (
          actionId != EditorInfo.IME_ACTION_NEXT &&
          actionId != EditorInfo.IME_ACTION_DONE &&
          !isEnter
        ) {
          return@setOnEditorActionListener false
        }
        // Consume Enter DOWN without moving focus so TextView delivers the matching UP to this
        // same view instead of advancing focus a second time on the newly focused field.
        if (event != null && (event.action != KeyEvent.ACTION_UP || event.isCanceled)) {
          return@setOnEditorActionListener true
        }
        if (index < inputs.lastIndex) {
          inputs[index + 1].requestFocus()
        } else if (canSubmit()) {
          onConfirm()
        } else {
          firstMissingInput()?.requestFocus()
        }
        true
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
          if (!cont.isActive) return@post
          val activity = runCatching { AndroidHost.activity }.getOrNull()
          if (activity == null || activity.isFinishing || activity.isDestroyed) {
            if (cont.isActive) cont.resume(null)
            return@post
          }
          var resolved = false
          val (scroll, inputs) = buildSecretPromptContent(activity, fields)
          fun canSubmit(): Boolean {
            var hasValue = false
            for (index in fields.indices) {
              val filled = !inputs[index].text.isNullOrBlank()
              if (filled) {
                hasValue = true
              } else if (fields[index].optional != true) {
                return false
              }
            }
            return hasValue
          }
          fun firstMissingInput(): EditText? =
            fields.indices.firstOrNull { index ->
              fields[index].optional != true && inputs[index].text.isNullOrBlank()
            }?.let { inputs[it] }
              ?: inputs.firstOrNull { it.text.isNullOrBlank() }
          fun clearInputs() {
            for (input in inputs) input.text?.clear()
          }
          val builder = MaterialAlertDialogBuilder(activity)
            .setTitle(title)
            .setView(scroll)
            .setPositiveButton(confirmTitle, null)
            .setNegativeButton(cancelTitle, null)
            .setOnCancelListener { clearInputs() }
            .setOnDismissListener {
              clearInputs()
              if (!resolved) {
                resolved = true
                if (cont.isActive) cont.resume(null)
              }
            }
          if (message.isNotEmpty()) builder.setMessage(message)
          val dialog = builder.showThemed {
            it.window?.decorView?.importantForAutofill =
              View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
            it.window?.setSoftInputMode(
              WindowManager.LayoutParams.SOFT_INPUT_STATE_VISIBLE or
                WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE,
            )
          }
          val positiveButton = dialog.getButton(DialogInterface.BUTTON_POSITIVE)
          val negativeButton = dialog.getButton(DialogInterface.BUTTON_NEGATIVE)
          fun confirmAndDismiss() {
            if (resolved || !canSubmit()) return
            resolved = true
            val values = inputs.map { it.text?.toString() ?: "" }.toTypedArray()
            // Emptied before the dialog closes so autofill never offers to save typed secrets.
            clearInputs()
            dialog.dismiss()
            if (cont.isActive) cont.resume(values)
          }
          fun cancelAndDismiss() {
            if (resolved) return
            resolved = true
            clearInputs()
            dialog.dismiss()
            if (cont.isActive) cont.resume(null)
          }
          positiveButton?.setOnClickListener { confirmAndDismiss() }
          negativeButton?.setOnClickListener { cancelAndDismiss() }
          dialog.onBackPressedDispatcher.addCallback(
            dialog,
            object : OnBackPressedCallback(true) {
              override fun handleOnBackPressed() {
                cancelAndDismiss()
              }
            },
          )
          wireSecretPromptInputs(
            inputs = inputs,
            canSubmit = ::canSubmit,
            firstMissingInput = ::firstMissingInput,
            onTextChanged = { if (!resolved) positiveButton?.isEnabled = canSubmit() },
            onConfirm = ::confirmAndDismiss,
          )
          positiveButton?.isEnabled = canSubmit()
          inputs.firstOrNull()?.requestFocus()
          cont.invokeOnCancellation {
            mainHandler.post {
              resolved = true
              clearInputs()
              if (dialog.isShowing) dialog.dismiss()
            }
          }
        }
      }
    }

  override fun pickDate(
    title: String,
    confirmTitle: String,
    initialIso: String,
    minimumIso: String,
  ): Promise<String?> =
    Promise.async {
      val initialInstant = runCatching { Instant.parse(initialIso) }.getOrNull() ?: Instant.now()
      val minInstant = runCatching { Instant.parse(minimumIso) }.getOrNull()
      val zone = ZoneId.systemDefault()
      val initialLocal = initialInstant.atZone(zone)
      val initialUtcMidnight = initialLocal.toLocalDate()
        .atStartOfDay(ZoneOffset.UTC)
        .toInstant()
        .toEpochMilli()

      val pickedDateUtcMs = suspendCancellableCoroutine<Long?> { cont ->
        mainHandler.post {
          val activity = runCatching { AndroidHost.activity }.getOrNull()
          if (activity == null || activity.supportFragmentManager.isStateSaved) {
            if (cont.isActive) cont.resume(null)
            return@post
          }
          val constraintsBuilder = CalendarConstraints.Builder()
          if (minInstant != null) {
            val minUtcMidnight = minInstant.atZone(zone).toLocalDate()
              .atStartOfDay(ZoneOffset.UTC)
              .toInstant()
              .toEpochMilli()
            constraintsBuilder.setStart(minUtcMidnight)
            constraintsBuilder.setValidator(DateValidatorPointForward.from(minUtcMidnight))
          }
          var resolved = false
          val datePicker = MaterialDatePicker.Builder.datePicker()
            .setTitleText(title.ifEmpty { "Select date" })
            .setSelection(initialUtcMidnight)
            .setCalendarConstraints(constraintsBuilder.build())
            .build()
          datePicker.addOnPositiveButtonClickListener { selection ->
            if (!resolved) {
              resolved = true
              if (cont.isActive) cont.resume(selection)
            }
          }
          datePicker.addOnNegativeButtonClickListener {
            if (!resolved) {
              resolved = true
              if (cont.isActive) cont.resume(null)
            }
          }
          datePicker.addOnCancelListener {
            if (!resolved) {
              resolved = true
              if (cont.isActive) cont.resume(null)
            }
          }
          datePicker.addOnDismissListener {
            if (!resolved) {
              resolved = true
              if (cont.isActive) cont.resume(null)
            }
          }
          datePicker.show(activity.supportFragmentManager, "t3_date_picker")
        }
      } ?: return@async null

      val pickedTime = suspendCancellableCoroutine<Pair<Int, Int>?> { cont ->
        mainHandler.post {
          val activity = runCatching { AndroidHost.activity }.getOrNull()
          if (activity == null || activity.supportFragmentManager.isStateSaved) {
            if (cont.isActive) cont.resume(null)
            return@post
          }
          val is24h = android.text.format.DateFormat.is24HourFormat(activity)
          var resolved = false
          val timePicker = MaterialTimePicker.Builder()
            .setTitleText(title.ifEmpty { "Select time" })
            .setPositiveButtonText(confirmTitle.ifEmpty { okTitle })
            .setNegativeButtonText(cancelTitle)
            .setTimeFormat(if (is24h) TimeFormat.CLOCK_24H else TimeFormat.CLOCK_12H)
            .setHour(initialLocal.hour)
            .setMinute(initialLocal.minute)
            .build()
          timePicker.addOnPositiveButtonClickListener {
            if (!resolved) {
              resolved = true
              if (cont.isActive) cont.resume(timePicker.hour to timePicker.minute)
            }
          }
          timePicker.addOnNegativeButtonClickListener {
            if (!resolved) {
              resolved = true
              if (cont.isActive) cont.resume(null)
            }
          }
          timePicker.addOnCancelListener {
            if (!resolved) {
              resolved = true
              if (cont.isActive) cont.resume(null)
            }
          }
          timePicker.addOnDismissListener {
            if (!resolved) {
              resolved = true
              if (cont.isActive) cont.resume(null)
            }
          }
          timePicker.show(activity.supportFragmentManager, "t3_time_picker")
        }
      } ?: return@async null

      val pickedLocalDate = Instant.ofEpochMilli(pickedDateUtcMs).atZone(ZoneOffset.UTC).toLocalDate()
      val pickedZoned = ZonedDateTime.of(
        pickedLocalDate.year,
        pickedLocalDate.monthValue,
        pickedLocalDate.dayOfMonth,
        pickedTime.first,
        pickedTime.second,
        0,
        0,
        zone,
      )
      var chosen = pickedZoned.toInstant()
      // A repeated local time resolves to its first occurrence; use the second once the first has passed.
      if (minInstant != null && chosen.isBefore(minInstant)) {
        chosen = pickedZoned.withLaterOffsetAtOverlap().toInstant()
      }
      if (minInstant != null && chosen.isBefore(minInstant)) {
        chosen = minInstant
      }
      chosen.toString()
    }

  override fun showToast(
    message: String,
    actionTitle: String,
    inSidebar: Boolean,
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
      sitOnBottomChrome(snackbar, root)
      snackbar.show()
    }
  }

  // Gmail's snackbar: it sits on the tab bar instead of covering it (staying in the sidebar column
  // when the bar is there), pushes the compose FAB up while it shows, and swipes away sideways.
  private fun sitOnBottomChrome(snackbar: Snackbar, root: View) {
    val view = snackbar.view
    val density = view.resources.displayMetrics.density
    // translationX is the sidebar column offset plus the swipe; the preDraw pass owns the sum.
    var columnX = 0f
    var dragX = 0f
    fun place() {
      val x = columnX + dragX
      if (view.translationX != x) view.translationX = x
      view.alpha = (1f - abs(dragX) / view.width.coerceAtLeast(1)).coerceIn(0f, 1f)
    }
    swipeToDismiss(snackbar, { dragX }) {
      dragX = it
      place()
    }
    val bar = AndroidNavigationChrome.bottomBar?.get()?.takeIf { it.isShown } ?: return
    snackbar.anchorView = bar
    snackbar.animationMode = Snackbar.ANIMATION_MODE_SLIDE
    val inColumn = bar.width < root.width
    val inset = (8 * density).toInt()
    if (inColumn) {
      (view.layoutParams as? FrameLayout.LayoutParams)?.let {
        it.width = bar.width - 2 * inset
        it.gravity = Gravity.START or Gravity.BOTTOM
        view.layoutParams = it
      }
    }
    val fab = AndroidNavigationChrome.composeFab?.get()?.takeIf { it.isShown }
    val gap = 16 * density
    val at = IntArray(2)
    val follow = android.view.ViewTreeObserver.OnPreDrawListener {
      if (inColumn) {
        bar.getLocationInWindow(at)
        val barLeft = at[0] + inset
        view.getLocationInWindow(at)
        columnX = barLeft - (at[0] - view.translationX)
        place()
      }
      // Material lays the snackbar out invisible before it starts sliding in.
      if (fab != null && fabLifter === snackbar && view.isLaidOut && view.visibility == View.VISIBLE) {
        view.getLocationInWindow(at)
        val snackTop = at[1]
        fab.getLocationInWindow(at)
        val fabBottom = at[1] - fab.translationY + fab.height
        fab.translationY = -(fabBottom + gap - snackTop).coerceAtLeast(0f)
      }
      true
    }
    val observer = bar.viewTreeObserver
    observer.addOnPreDrawListener(follow)
    if (fab != null) fabLifter = snackbar
    snackbar.addCallback(
      object : Snackbar.Callback() {
        override fun onDismissed(transientBottomBar: Snackbar?, event: Int) {
          if (observer.isAlive) observer.removeOnPreDrawListener(follow)
          // A replacement that lifts the FAB has taken it over; otherwise put it back.
          if (fabLifter === transientBottomBar) {
            fabLifter = null
            fab?.animate()?.translationY(0f)?.setDuration(150)?.start()
          }
        }
      },
    )
  }

  // Material's SwipeDismissBehavior needs a CoordinatorLayout, and the content root is a plain
  // FrameLayout, so the snackbar tracks the finger itself: past half its width or a fling dismisses.
  @SuppressLint("ClickableViewAccessibility")
  private fun swipeToDismiss(snackbar: Snackbar, drag: () -> Float, setDrag: (Float) -> Unit) {
    val view = snackbar.view
    val config = android.view.ViewConfiguration.get(view.context)
    var downX = 0f
    var dragging = false
    var settle: android.animation.ValueAnimator? = null
    var velocity: android.view.VelocityTracker? = null
    val timeout = snackbar.duration
    // show() on the current snackbar only resets its timeout: hold it while the finger is down.
    fun holdTimeout(hold: Boolean) {
      snackbar.duration = if (hold) Snackbar.LENGTH_INDEFINITE else timeout
      snackbar.show()
    }
    fun animateTo(target: Float, then: () -> Unit) {
      settle?.cancel()
      settle = android.animation.ValueAnimator.ofFloat(drag(), target).apply {
        duration = 200
        interpolator = android.view.animation.PathInterpolator(0.2f, 0f, 0f, 1f)
        addUpdateListener { setDrag(it.animatedValue as Float) }
        addListener(
          object : android.animation.AnimatorListenerAdapter() {
            override fun onAnimationEnd(animation: android.animation.Animator) = then()
          },
        )
        start()
      }
    }
    view.setOnTouchListener { _, event ->
      when (event.actionMasked) {
        MotionEvent.ACTION_DOWN -> {
          settle?.cancel()
          holdTimeout(true)
          downX = event.rawX - drag()
          dragging = drag() != 0f
          velocity = android.view.VelocityTracker.obtain().also { it.addMovement(event) }
          true
        }
        MotionEvent.ACTION_MOVE -> {
          velocity?.addMovement(event)
          val dx = event.rawX - downX
          if (!dragging && abs(dx) > config.scaledTouchSlop) {
            dragging = true
            downX += if (dx > 0) config.scaledTouchSlop else -config.scaledTouchSlop
            view.parent?.requestDisallowInterceptTouchEvent(true)
          }
          if (dragging) setDrag(event.rawX - downX)
          true
        }
        MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
          val tracker = velocity
          velocity = null
          tracker?.addMovement(event)
          tracker?.computeCurrentVelocity(1000)
          val vx = tracker?.xVelocity ?: 0f
          tracker?.recycle()
          val dx = drag()
          val flung = event.actionMasked == MotionEvent.ACTION_UP &&
            abs(vx) > config.scaledMinimumFlingVelocity * 4 && (dx == 0f || vx * dx > 0)
          if (dragging && (abs(dx) > view.width / 2f || flung)) {
            val direction = if (dx != 0f) Math.signum(dx) else Math.signum(vx)
            animateTo(direction * view.width) { snackbar.dismiss() }
          } else {
            holdTimeout(false)
            if (dx != 0f) animateTo(0f) {}
          }
          dragging = false
          true
        }
        else -> false
      }
    }
  }


  override fun hideToast() {
    mainHandler.post {
      activeSnackbar?.dismiss()
      activeSnackbar = null
    }
  }

  override fun pickMedia(options: AttachmentPickerOptions): Promise<AttachmentPickResult> =
    Promise.async {
      val limit = options.selectionLimit.toInt().coerceAtLeast(1)
      val mediaType = if (options.includeVideos) {
        ActivityResultContracts.PickVisualMedia.ImageAndVideo
      } else {
        ActivityResultContracts.PickVisualMedia.ImageOnly
      }
      val uris = suspendCancellableCoroutine<List<Uri>> { cont ->
        mainHandler.post {
          val activity = runCatching { AndroidHost.activity }.getOrNull()
          if (activity == null) {
            if (cont.isActive) cont.resume(emptyList())
            return@post
          }
          val key = "t3_uikit_media_${requestSeq.incrementAndGet()}"
          if (limit == 1) {
            val launcher = activity.activityResultRegistry.register(
              key,
              ActivityResultContracts.PickVisualMedia(),
            ) { uri ->
              if (cont.isActive) cont.resume(if (uri != null) listOf(uri) else emptyList())
            }
            cont.invokeOnCancellation { mainHandler.post { launcher.unregister() } }
            launcher.launch(PickVisualMediaRequest(mediaType))
          } else {
            val launcher = activity.activityResultRegistry.register(
              key,
              ActivityResultContracts.PickMultipleVisualMedia(limit),
            ) { list ->
              if (cont.isActive) cont.resume(list)
            }
            cont.invokeOnCancellation { mainHandler.post { launcher.unregister() } }
            launcher.launch(PickVisualMediaRequest(mediaType))
          }
        }
      }
      if (uris.isEmpty()) return@async AttachmentPickResult(emptyArray(), emptyArray())
      withContext(Dispatchers.IO) {
        AttachmentImporter.importUris(AndroidHost.context, uris, options, treatImagesOnlyAsImage = true)
      }
    }

  override fun takePhoto(options: AttachmentPickerOptions): Promise<AttachmentPickResult> =
    Promise.async {
      if (!requestCameraPermission().await()) throw Error("Camera access was denied.")
      val dir = File(AndroidHost.context.cacheDir, "t3code/camera").apply { mkdirs() }
      val id = System.currentTimeMillis()
      val photo = File(dir, "photo-$id.jpg")
      val video = File(dir, "video-$id.mp4")
      try {
        val file = suspendCancellableCoroutine<File?> { cont ->
          mainHandler.post {
            if (!cont.isActive) return@post
            val activity = runCatching { AndroidHost.activity }.getOrNull()
            if (activity == null) {
              cont.resume(null)
              return@post
            }
            composerCamera?.cancel()
            pendingCapture?.let { finishCapture(it, Result.success(false)) }
            if (options.includeVideos && options.maxVideoBytes > 0) {
              try {
                val camera = ComposerCamera(activity, options, cancelTitle, photo, video) { result ->
                  composerCamera = null
                  if (cont.isActive) cont.resumeWith(result)
                }
                composerCamera = camera
                cont.invokeOnCancellation { mainHandler.post { camera.cancel() } }
                camera.show()
              } catch (error: Exception) {
                if (cont.isActive) cont.resumeWith(Result.failure(error))
              }
              return@post
            }
            val capture = PendingCapture { result ->
              if (cont.isActive) cont.resumeWith(result.map { if (it) photo else null })
            }
            cont.invokeOnCancellation { mainHandler.post { finishCapture(capture, Result.success(false)) } }
            try {
              val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", photo)
              pendingCapture = capture
              registerCapture(activity, capture)
              capture.launcher?.launch(uri)
            } catch (error: Exception) {
              finishCapture(capture, Result.failure(error))
            }
          }
        }
        if (file == null || file.length() == 0L) return@async AttachmentPickResult(emptyArray(), emptyArray())
        withContext(Dispatchers.IO) {
          AttachmentImporter.importUris(
            AndroidHost.context,
            listOf(Uri.fromFile(file)),
            options,
            treatImagesOnlyAsImage = true,
          )
        }
      } finally {
        photo.delete()
        video.delete()
      }
    }

  override fun pickDocuments(options: AttachmentPickerOptions): Promise<AttachmentPickResult> =
    Promise.async {
      val uris = suspendCancellableCoroutine<List<Uri>> { cont ->
        mainHandler.post {
          val activity = runCatching { AndroidHost.activity }.getOrNull()
          if (activity == null) {
            if (cont.isActive) cont.resume(emptyList())
            return@post
          }
          val key = "t3_uikit_docs_${requestSeq.incrementAndGet()}"
          val launcher = activity.activityResultRegistry.register(
            key,
            ActivityResultContracts.OpenMultipleDocuments(),
          ) { list ->
            if (cont.isActive) cont.resume(list)
          }
          cont.invokeOnCancellation { mainHandler.post { launcher.unregister() } }
          launcher.launch(arrayOf("*/*"))
        }
      }
      if (uris.isEmpty()) return@async AttachmentPickResult(emptyArray(), emptyArray())
      withContext(Dispatchers.IO) {
        AttachmentImporter.importUris(AndroidHost.context, uris, options, treatImagesOnlyAsImage = false)
      }
    }

  override fun importAttachmentFiles(
    fileURLs: Array<String>,
    options: AttachmentPickerOptions,
  ): Promise<AttachmentPickResult> =
    Promise.async {
      if (fileURLs.isEmpty()) return@async AttachmentPickResult(emptyArray(), emptyArray())
      val uris = fileURLs.map { raw ->
        if (raw.startsWith("file://") || raw.startsWith("content://")) Uri.parse(raw)
        else Uri.fromFile(File(raw))
      }
      withContext(Dispatchers.IO) {
        AttachmentImporter.importUris(AndroidHost.context, uris, options, treatImagesOnlyAsImage = true)
      }
    }

  override fun previewCacheFiles(paths: Array<String>, names: Array<String>, index: Double) {
    mainHandler.post {
      val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return@post
      CacheFilePreviewer.show(activity, paths, names, index.toInt())
    }
  }

  // Android opens images in the ImagePreview screen instead; JS never calls these there.
  override fun presentImageViewer(
    items: Array<ImageViewerItem>,
    selectedIndex: Double,
    labels: ImageViewerLabels,
    onDismiss: Callback<() -> Unit>,
  ) {
    onDismiss.callAndForget()
  }

  override fun updateImageViewer(index: Double, url: String) {}

  override fun impactHaptic() {
    mainHandler.post {
      val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return@post
      activity.window.decorView.performHapticFeedback(HapticFeedbackConstants.CONTEXT_CLICK)
    }
  }

  override fun isHitchRecording(): Boolean = AndroidHitchMonitor.isEnabled(AndroidHost.context)

  override fun setHitchRecording(enabled: Boolean) {
    val activity = runCatching { AndroidHost.activity }.getOrNull()
    AndroidHitchMonitor.setEnabled(AndroidHost.context, activity, enabled)
  }

  override fun hitchReport(): String = AndroidHitchMonitor.report(AndroidHost.context)

  override fun clearHitches() {
    AndroidHitchMonitor.clear()
  }

  override fun preloadSymbols(symbols: Array<SymbolPreload>) {}

  override fun rasterizeSvg(svg: String, pixelSize: Double): Promise<ArrayBuffer> =
    Promise.async {
      val png = withContext(Dispatchers.Default) {
        SvgRasterizer.rasterizeToPng(svg, pixelSize.toInt())
      }
      ArrayBuffer.copy(ByteBuffer.wrap(png))
    }

  override fun videoPoster(url: String, maxEdge: Double): Promise<ArrayBuffer> =
    Promise.async {
      val jpeg = withContext(Dispatchers.IO) {
        val retriever = android.media.MediaMetadataRetriever()
        try {
          if (url.startsWith("file://")) retriever.setDataSource(android.net.Uri.parse(url).path)
          else retriever.setDataSource(url, HashMap())
          val edge = maxEdge.toInt()
          val metadata = { key: Int -> retriever.extractMetadata(key)?.toIntOrNull() ?: 0 }
          val codedWidth = metadata(android.media.MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)
          val codedHeight = metadata(android.media.MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)
          val rotation = metadata(android.media.MediaMetadataRetriever.METADATA_KEY_VIDEO_ROTATION)
          val turned = rotation == 90 || rotation == 270
          val videoWidth = if (turned) codedHeight else codedWidth
          val videoHeight = if (turned) codedWidth else codedHeight
          // The platform enlarges a small frame to fill the box it is given, and the poster's size
          // is read as the video's, so the box is never larger than the video itself.
          val fit =
            if (videoWidth > 0 && videoHeight > 0) {
              minOf(1.0, edge.toDouble() / maxOf(videoWidth, videoHeight))
            } else {
              0.0
            }
          val boxWidth = if (fit > 0.0) maxOf(1, (videoWidth * fit).toInt()) else edge
          val boxHeight = if (fit > 0.0) maxOf(1, (videoHeight * fit).toInt()) else edge
          // A scaled decode keeps a 4K frame from costing tens of MB per poster.
          val frame =
            (if (android.os.Build.VERSION.SDK_INT >= 27) {
              retriever.getScaledFrameAtTime(
                0, android.media.MediaMetadataRetriever.OPTION_CLOSEST_SYNC, boxWidth, boxHeight)
            } else {
              retriever.getFrameAtTime(0)
            }) ?: error("The video has no frame to show.")
          val scale = minOf(1.0, maxEdge / maxOf(frame.width, frame.height))
          val poster =
            if (scale < 1.0) {
              android.graphics.Bitmap.createScaledBitmap(
                frame,
                maxOf(1, (frame.width * scale).toInt()),
                maxOf(1, (frame.height * scale).toInt()),
                true,
              )
            } else {
              frame
            }
          try {
            java.io.ByteArrayOutputStream().also {
              poster.compress(android.graphics.Bitmap.CompressFormat.JPEG, 80, it)
            }.toByteArray()
          } finally {
            if (poster !== frame) poster.recycle()
            frame.recycle()
          }
        } finally {
          retriever.release()
        }
      }
      ArrayBuffer.copy(ByteBuffer.wrap(jpeg))
    }

  override fun setFocusedTextSelection(start: Double, end: Double) {
    mainHandler.post {
      val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return@post
      val edit = activity.currentFocus as? EditText ?: return@post
      val len = edit.text?.length ?: 0
      edit.setSelection(start.toInt().coerceIn(0, len), end.toInt().coerceIn(0, len))
    }
  }

  override fun reducesMotion(): Boolean = !ValueAnimator.areAnimatorsEnabled()

  override fun isListScrolling(): Boolean = ListScrollActivity.isScrolling

  override fun bottomBarLine(): Double? =
    AndroidNavigationChrome.bottomChromeLinePx.takeIf { it >= 0 }
      ?.let { it / Resources.getSystem().displayMetrics.density.toDouble() }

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

  // Like apps/mobile's dictation pill: 16 dp above a composer's height over the navigation bar, or
  // above the tab bar and compose button where they reach higher.
  private fun voicePillBottom(decor: View, dp: (Int) -> Int): Int {
    val nav =
      ViewCompat.getRootWindowInsets(decor)?.getInsets(WindowInsetsCompat.Type.navigationBars())?.bottom ?: 0
    var top = nav + dp(72)
    val at = IntArray(2)
    for (chrome in listOfNotNull(AndroidNavigationChrome.bottomBar?.get(), AndroidNavigationChrome.composeFab?.get())) {
      if (!chrome.isShown) continue
      chrome.getLocationInWindow(at)
      top = max(top, decor.height - at[1])
    }
    return top + dp(16)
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
        )
        decor.addView(this, params)
        voicePillView = this
      }
      (pill.layoutParams as? FrameLayout.LayoutParams)?.let {
        val bottom = voicePillBottom(decor, dp)
        if (it.bottomMargin != bottom) {
          it.bottomMargin = bottom
          pill.layoutParams = it
        }
      }

      pill.removeAllViews()
      pill.setPadding(dp(10), 0, dp(8), 0)
      val isRecording = phase == "recording"
      val isError = phase == "error"

      // The pill's buttons draw Pierre glyphs, like the rest of the native chrome.
      fun pillButton(icon: String, tint: Int, description: String, onPress: () -> Unit) = ImageView(activity).apply {
        val id = activity.resources.getIdentifier(icon, "drawable", activity.packageName)
        if (id != 0) setImageDrawable(activity.resources.getDrawable(id, activity.theme)?.mutate()?.apply { setTint(tint) })
        contentDescription = description
        setPadding(dp(5), dp(5), dp(5), dp(5))
        layoutParams = LinearLayout.LayoutParams(dp(28), dp(28))
        setOnClickListener { onPress() }
      }
      pill.addView(pillButton("ic_pierre_x", muted, activity.getString(android.R.string.cancel)) { onCancel.callAndForget() })

      val titleView = TextView(activity).apply {
        text = if (isError) statusLabel else if (isRecording) "$label · $elapsedText" else statusLabel
        setTextColor(if (isError) danger else fg)
        setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
        maxWidth = dp(180)
        isSingleLine = true
      }
      pill.addView(titleView)

      if (isRecording) {
        pill.addView(pillButton("ic_pierre_check", fg, activity.getString(android.R.string.ok)) { onStop.callAndForget() })
      } else if (isError && retryable) {
        pill.addView(pillButton("ic_pierre_arrows_clockwise", fg, statusLabel) { onRetry.callAndForget() })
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
    mainHandler.post {
      applyTextInputColors(style)
      val activity = runCatching { AndroidHost.activity }.getOrNull()
      AndroidNavigationChrome.applyNavigationConfig(style, activity)
    }
  }

  // Nitro UI's TextInput takes no color props, so the theme's colors ride on the chrome config.
  // A bundle that predates them leaves the inputs on the Activity theme.
  private fun applyTextInputColors(config: String) {
    fun color(json: JSONObject, key: String): Int? =
      json.optString(key).takeIf { it.isNotEmpty() }?.let(HybridComposerEditorView::parseColor)
    val json = runCatching { JSONObject(config) }.getOrNull() ?: return
    T3MenuStyle.update(json)
    val text = color(json, "inputText") ?: return
    val placeholder = color(json, "inputPlaceholder") ?: return
    confirmColors = color(json, "prominentAction")?.let { bg ->
      color(json, "prominentActionFg")?.let { fg -> bg to fg }
    }
    val cursor = color(json, "inputCursor") ?: return
    val selection = (cursor and 0x00FFFFFF) or (0x52 shl 24)
    TextInputTheme.colors = TextInputColors(text, placeholder, cursor, selection)
  }


  override fun chromePosture(): String = "phone"

  override fun setOnChromePostureChanged(listener: Callback<(posture: String) -> Unit>?) {
    // iOS-only Duo/iPad chrome posture; Android uses width-driven layout directly.
  }

  private class PendingCapture(val onDone: (Result<Boolean>) -> Unit) {
    var launcher: ActivityResultLauncher<Uri>? = null
  }

  private fun registerCapture(activity: FragmentActivity, capture: PendingCapture) {
    capture.launcher = activity.activityResultRegistry.register(
      CAPTURE_KEY,
      ActivityResultContracts.TakePicture(),
    ) { saved -> finishCapture(capture, Result.success(saved)) }
  }

  private fun finishCapture(capture: PendingCapture, result: Result<Boolean>) {
    if (pendingCapture === capture) pendingCapture = null
    capture.launcher?.unregister()
    capture.launcher = null
    capture.onDone(result)
  }

  companion object : HybridT3UIKitSpec.Companion {
    /**
     * The theme's prominent action background and foreground, for a sheet's confirm button.
     * Shared: the theme reaches one T3UIKit instance and a sheet may open from another.
     */
    @Volatile private var confirmColors: Pair<Int, Int>? = null
    private const val CAPTURE_KEY = "t3_uikit_camera_photo"
    private var composerCamera: ComposerCamera? = null
    @Volatile private var pendingCapture: PendingCapture? = null
    private const val PERMS_PREFS = "com.t3tools.nitrotrial.permissions"
    private const val KEY_ASKED_CAMERA = "asked_camera"
    private val requestSeq = AtomicInteger(0)
    private val mainHandler = Handler(Looper.getMainLooper())
    private var cancelTitle = "Cancel"
    private var okTitle = "OK"
    private var activeSnackbar: Snackbar? = null
    private var fabLifter: Snackbar? = null
    private var activeSheet: BottomSheetDialog? = null
    private var voicePillView: LinearLayout? = null
    private var enabledHardwareCommands: Set<String> = emptySet()
    private var hardwareCommandCallback: Callback<(command: String) -> Unit>? = null
    var composeTabCallback: Callback<() -> Unit>? = null
      private set

    private var jumpModifierReported = false

    fun handleHardwareKeyEvent(event: KeyEvent): Boolean {
      trackJumpModifier(event)
      if (event.action != KeyEvent.ACTION_DOWN || event.repeatCount != 0) return false
      val callback = hardwareCommandCallback ?: return false
      if (enabledHardwareCommands.isEmpty()) return false
      val command = hardwareCommandFor(event) ?: return false
      if (!enabledHardwareCommands.contains(command)) return false
      callback.callAndForget(command)
      return true
    }

    /** Reports Ctrl or Meta held on its own, for the thread jump hints. */
    private fun trackJumpModifier(event: KeyEvent) {
      val modifierKey = event.keyCode in JUMP_MODIFIER_KEYS
      // A modifier's own press may not carry its meta state yet.
      val ctrl = event.isCtrlPressed ||
        event.keyCode == KeyEvent.KEYCODE_CTRL_LEFT || event.keyCode == KeyEvent.KEYCODE_CTRL_RIGHT
      val meta = event.isMetaPressed ||
        event.keyCode == KeyEvent.KEYCODE_META_LEFT || event.keyCode == KeyEvent.KEYCODE_META_RIGHT
      val modifierAlone = ctrl != meta && !event.isShiftPressed && !event.isAltPressed
      when {
        event.action == KeyEvent.ACTION_DOWN && modifierKey && modifierAlone -> {
          if (jumpModifierReported || !enabledHardwareCommands.contains("thread.jump.1")) return
          val callback = hardwareCommandCallback ?: return
          jumpModifierReported = true
          callback.callAndForget("threadJumpHold")
        }
        // A digit keeps the hints for the next jump; any other key makes this another shortcut.
        event.action == KeyEvent.ACTION_DOWN &&
          modifierAlone &&
          event.keyCode in KeyEvent.KEYCODE_1..KeyEvent.KEYCODE_9 -> {}
        event.action == KeyEvent.ACTION_DOWN || modifierKey -> releaseJumpModifier()
      }
    }

    /** For a lost window focus, where the modifier's release never arrives. */
    fun releaseJumpModifier() {
      if (!jumpModifierReported) return
      jumpModifierReported = false
      hardwareCommandCallback?.callAndForget("threadJumpRelease")
    }

    private val JUMP_MODIFIER_KEYS = setOf(
      KeyEvent.KEYCODE_CTRL_LEFT,
      KeyEvent.KEYCODE_CTRL_RIGHT,
      KeyEvent.KEYCODE_META_LEFT,
      KeyEvent.KEYCODE_META_RIGHT,
    )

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
      if ((event.isCtrlPressed || event.isMetaPressed) && event.isAltPressed && !event.isShiftPressed) {
        return when (event.keyCode) {
          KeyEvent.KEYCODE_I -> "toggleInspector"
          KeyEvent.KEYCODE_O -> "arrangeThreads"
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
      AndroidNavigationChrome.applyWindowChrome(activity)
    }

    override fun constructor() = HybridT3UIKit()
  }
}
