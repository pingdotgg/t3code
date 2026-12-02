package com.margelo.nitro.app.t3uikit

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Typeface
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.LayerDrawable
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.text.Editable
import android.text.InputType
import android.text.TextWatcher
import android.util.Base64
import android.util.TypedValue
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.KeyEvent
import android.view.Menu
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.InputMethodManager
import android.webkit.MimeTypeMap
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.PopupMenu
import android.widget.TextView
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.fragment.app.FragmentActivity
import com.google.android.material.bottomnavigation.BottomNavigationView
import com.google.android.material.navigation.NavigationBarView
import com.google.android.material.shape.CornerFamily
import com.google.android.material.shape.ShapeAppearanceModel
import com.google.android.material.bottomsheet.BottomSheetBehavior
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.bottomsheet.BottomSheetDragHandleView
import com.google.android.material.button.MaterialButton
import com.google.android.material.datepicker.CalendarConstraints
import com.google.android.material.datepicker.DateValidatorPointForward
import com.google.android.material.datepicker.MaterialDatePicker
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.snackbar.Snackbar
import com.google.android.material.timepicker.MaterialTimePicker
import com.google.android.material.timepicker.TimeFormat
import com.margelo.nitro.core.ArrayBuffer
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.Promise
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.ActivityAttachment
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.HybridViewController
import com.margelo.nitro.renderer.HybridViewControllerSpec
import com.margelo.nitro.renderer.ListScrollActivity
import java.io.File
import java.nio.ByteBuffer
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.ZonedDateTime
import java.util.Locale
import java.util.WeakHashMap
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlin.coroutines.resume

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
      var chosen = ZonedDateTime.of(
        pickedLocalDate.year,
        pickedLocalDate.monthValue,
        pickedLocalDate.dayOfMonth,
        pickedTime.first,
        pickedTime.second,
        0,
        0,
        zone,
      ).toInstant()
      if (minInstant != null && chosen.isBefore(minInstant)) {
        chosen = minInstant
      }
      chosen.toString()
    }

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

  override fun rasterizeSvg(svg: String, pixelSize: Double): Promise<ArrayBuffer> =
    Promise.async {
      val png = withContext(Dispatchers.Default) {
        SvgRasterizer.rasterizeToPng(svg, pixelSize.toInt())
      }
      ArrayBuffer.copy(ByteBuffer.wrap(png))
    }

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
    private const val PERMS_PREFS = "com.t3tools.nitrotrial.permissions"
    private const val KEY_ASKED_CAMERA = "asked_camera"
    private val requestSeq = AtomicInteger(0)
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
      if ((event.isCtrlPressed || event.isMetaPressed) && event.isAltPressed && !event.isShiftPressed) {
        return when (event.keyCode) {
          KeyEvent.KEYCODE_I -> "toggleInspector"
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

    private data class TabBarState(
      var insetLeft: Int = 0,
      var insetRight: Int = 0,
      var insetBottom: Int = 0,
      var appliedStyle: String? = null,
      var appliedDark: Boolean? = null,
      var appliedWidthPx: Int = -1,
      var appliedMenuCount: Int = -1,
    )

    private val tabBarStates = WeakHashMap<BottomNavigationView, TabBarState>()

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

      val state = tabBarStates[bar] ?: TabBarState().also { created ->
        tabBarStates[bar] = created
        ViewCompat.getRootWindowInsets(bar)
          ?.getInsets(WindowInsetsCompat.Type.systemBars())
          ?.let { sys ->
            created.insetLeft = sys.left
            created.insetRight = sys.right
            created.insetBottom = sys.bottom
          }
        // Override BottomNavigationView's built-in inset listener so floating One UI pills
        // put the gesture-bar inset into bottomMargin instead of internal bottom padding.
        ViewCompat.setOnApplyWindowInsetsListener(bar) { view, insets ->
          val sys = insets.getInsets(WindowInsetsCompat.Type.systemBars())
          if (
            created.insetLeft != sys.left ||
            created.insetRight != sys.right ||
            created.insetBottom != sys.bottom
          ) {
            created.insetLeft = sys.left
            created.insetRight = sys.right
            created.insetBottom = sys.bottom
            created.appliedStyle = null
            runCatching { AndroidHost.activity }.getOrNull()?.let { host ->
              applyTabBarLayoutAndTheme(host, bar, created)
            }
          }
          insets
        }
        if (bar.isAttachedToWindow) {
          ViewCompat.requestApplyInsets(bar)
        } else {
          bar.addOnAttachStateChangeListener(
            object : View.OnAttachStateChangeListener {
              override fun onViewAttachedToWindow(v: View) {
                v.removeOnAttachStateChangeListener(this)
                ViewCompat.requestApplyInsets(v)
              }

              override fun onViewDetachedFromWindow(v: View) = Unit
            },
          )
        }
        (bar.parent as? View)?.addOnLayoutChangeListener { parentView, left, _, right, _, oldLeft, _, oldRight, _ ->
          if (right - left != oldRight - oldLeft) {
            parentView.post {
              runCatching { AndroidHost.activity }.getOrNull()?.let { host ->
                applyTabBarLayoutAndTheme(host, bar, created)
              }
            }
          }
        }
      }

      applyTabBarLayoutAndTheme(activity, bar, state)
    }

    private fun applyTabBarLayoutAndTheme(
      activity: FragmentActivity,
      bar: BottomNavigationView,
      state: TabBarState,
    ) {
      val density = activity.resources.displayMetrics.density
      val dp = { value: Int -> (value * density).toInt() }
      val dark =
        (activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) ==
          Configuration.UI_MODE_NIGHT_YES
      val oneUi = androidNavStyle == "one-ui"
      val parentWidthPx =
        (bar.parent as? View)?.width?.takeIf { it > 0 } ?: activity.resources.displayMetrics.widthPixels
      val menuCount = bar.menu.size()
      val styleChanged = state.appliedStyle != androidNavStyle || state.appliedDark != dark
      val geometryChanged =
        styleChanged || state.appliedWidthPx != parentWidthPx || state.appliedMenuCount != menuCount

      val surface = if (dark) 0xFF0B0B0B.toInt() else 0xFFFFFFFF.toInt()
      val floatingSurface = if (dark) 0xFF18181B.toInt() else 0xFFFFFFFF.toInt()
      val divider = if (dark) 0xFF27272A.toInt() else 0xFFE4E4E7.toInt()
      val activePill =
        if (dark) {
          if (oneUi) 0xFF2E2E33.toInt() else 0xFF27272A.toInt()
        } else {
          0xFFEFEFF1.toInt()
        }
      val activeTint = if (dark) 0xFFFAFAFA.toInt() else 0xFF18181B.toInt()
      val inactiveTint = if (dark) 0xFFA1A1AA.toInt() else 0xFF71717A.toInt()

      if (styleChanged) {
        // Always show labels and disable shifting so 4+ tabs share one vertical icon baseline.
        if (bar.labelVisibilityMode != NavigationBarView.LABEL_VISIBILITY_LABELED) {
          bar.labelVisibilityMode = NavigationBarView.LABEL_VISIBILITY_LABELED
        }
        if (bar.isItemHorizontalTranslationEnabled) {
          bar.isItemHorizontalTranslationEnabled = false
        }
        if (bar.itemIconGravity != NavigationBarView.ITEM_ICON_GRAVITY_TOP) {
          bar.itemIconGravity = NavigationBarView.ITEM_ICON_GRAVITY_TOP
        }
        val targetItemGravity =
          if (oneUi) NavigationBarView.ITEM_GRAVITY_CENTER else NavigationBarView.ITEM_GRAVITY_TOP_CENTER
        if (bar.itemGravity != targetItemGravity) {
          bar.itemGravity = targetItemGravity
        }
        bar.itemIconSize = dp(24)
        bar.setLabelMaxLines(1)
        // Matching inactive/active label text sizes keeps Material's shiftAmountY at 0 so the
        // selected tab's icon never shifts vertically relative to unselected tabs.
        val labelAppearance = com.google.android.material.R.style.TextAppearance_Material3_LabelMedium
        bar.itemTextAppearanceInactive = labelAppearance
        bar.itemTextAppearanceActive = labelAppearance
        bar.setItemTextAppearanceActiveBoldEnabled(true)

        bar.isItemActiveIndicatorEnabled = true
        bar.itemActiveIndicatorWidth = dp(if (oneUi) 56 else 64)
        bar.itemActiveIndicatorHeight = dp(32)
        bar.itemActiveIndicatorColor = ColorStateList.valueOf(activePill)
        bar.itemActiveIndicatorShapeAppearance = ShapeAppearanceModel.builder()
          .setAllCorners(CornerFamily.ROUNDED, dp(16).toFloat())
          .build()

        val states = arrayOf(
          intArrayOf(android.R.attr.state_checked),
          intArrayOf(-android.R.attr.state_checked),
        )
        val colors = ColorStateList(states, intArrayOf(activeTint, inactiveTint))
        bar.itemIconTintList = colors
        bar.itemTextColor = colors

        (bar.parent as? View)?.setBackgroundColor(surface)

        if (oneUi) {
          bar.itemPaddingTop = dp(6)
          bar.activeIndicatorLabelPadding = dp(2)
          bar.itemPaddingBottom = dp(6)
          bar.minimumHeight = dp(66)
          (bar.getChildAt(0) as? View)?.minimumHeight = dp(64)
          val pill = GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(36).toFloat()
            setColor(floatingSurface)
            setStroke(dp(1), divider)
          }
          bar.background = pill
          bar.elevation = dp(6).toFloat()
          bar.clipToOutline = true
          bar.clipToPadding = false
        } else {
          bar.itemPaddingTop = dp(12)
          bar.activeIndicatorLabelPadding = dp(4)
          bar.itemPaddingBottom = dp(12)
          bar.minimumHeight = dp(76)
          (bar.getChildAt(0) as? View)?.minimumHeight = dp(76)
          val hairline = LayerDrawable(arrayOf(ColorDrawable(divider), ColorDrawable(surface))).apply {
            setLayerInset(1, 0, 1, 0, 0)
          }
          bar.background = hairline
          bar.elevation = 0f
          bar.clipToOutline = false
          bar.clipToPadding = true
        }
      }

      if (geometryChanged) {
        val lp = bar.layoutParams as? ViewGroup.MarginLayoutParams
        if (oneUi) {
          bar.setPadding(dp(8), 0, dp(8), 0)
          if (lp != null) {
            val edgeLeft = maxOf(state.insetLeft, dp(16))
            val edgeRight = maxOf(state.insetRight, dp(16))
            val availableWidth = (parentWidthPx - edgeLeft - edgeRight).coerceAtLeast(0)
            val tabCount = menuCount.coerceAtLeast(4)
            val maxPillWidth = (tabCount * dp(96)).coerceAtLeast(dp(360))
            val targetWidth =
              if (availableWidth > maxPillWidth) maxPillWidth else ViewGroup.LayoutParams.MATCH_PARENT
            lp.width = targetWidth
            lp.height = ViewGroup.LayoutParams.WRAP_CONTENT
            if (lp is LinearLayout.LayoutParams) {
              lp.gravity = Gravity.CENTER_HORIZONTAL
            }
            lp.setMargins(edgeLeft, dp(4), edgeRight, state.insetBottom + dp(6))
            bar.layoutParams = lp
          }
        } else {
          bar.setPadding(state.insetLeft, 0, state.insetRight, state.insetBottom)
          if (lp != null) {
            lp.width = ViewGroup.LayoutParams.MATCH_PARENT
            lp.height = ViewGroup.LayoutParams.WRAP_CONTENT
            if (lp is LinearLayout.LayoutParams) {
              lp.gravity = Gravity.NO_GRAVITY
            }
            lp.setMargins(0, 0, 0, 0)
            bar.layoutParams = lp
          }
        }
        state.appliedStyle = androidNavStyle
        state.appliedDark = dark
        state.appliedWidthPx = parentWidthPx
        state.appliedMenuCount = menuCount
      }
    }

    override fun constructor() = HybridT3UIKit()
  }
}
