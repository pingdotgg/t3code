package com.margelo.nitro.app.t3uikit

import android.app.Dialog
import android.content.DialogInterface
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.LinearLayout
import androidx.activity.ComponentDialog
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.doOnNextLayout
import androidx.fragment.app.DialogFragment
import androidx.fragment.app.FragmentActivity
import androidx.fragment.app.FragmentContainerView
import com.google.android.material.bottomsheet.BottomSheetBehavior
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.bottomsheet.BottomSheetDialogFragment
import com.google.android.material.bottomsheet.BottomSheetDragHandleView
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.navigation.AndroidNavigationChrome
import com.margelo.nitro.renderer.ActivityAttachment
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.Frame
import com.margelo.nitro.renderer.HybridViewController
import com.margelo.nitro.renderer.HybridViewControllerSpec
import com.margelo.nitro.renderer.HybridViewSpec
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.NitroViewGroup
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState

// Presents sheet and modal routes as a BottomSheetDialogFragment / DialogFragment so nested
// NavigationStacks receive a real FragmentManager host on Android.
class HybridModalScreen
private constructor(
  override val nativeState: ViewState,
) : HybridModalScreenSpec(), NativeView, ViewOperations by nativeState, ActivityAttachment {
  internal val contentController = HybridViewController()
  override val viewController: HybridViewControllerSpec = contentController
  override var presentation: String = "formSheet"
  override var detents: DoubleArray = DoubleArray(0)

  private var onDismiss: Callback<() -> Unit>? = null
  private var dialogFragment: DialogFragment? = null
  private var wantsPresented = false

  override fun setOnDismiss(listener: Callback<() -> Unit>?) {
    onDismiss = listener
  }

  internal var onDismissPrevented: (() -> Unit)? = null
    private set

  override fun setOnDismissPrevented(listener: Callback<() -> Unit>?) {
    onDismissPrevented = listener?.let { { it.callAndForget() } }
    (dialogFragment?.dialog as? GuardedSheetDialog)?.onDismissPrevented = onDismissPrevented
  }

  override fun dismiss() {
    wantsPresented = false
    mainHandler.post {
      val current = dialogFragment ?: return@post
      dialogFragment = null
      if (current.isAdded) current.dismissAllowingStateLoss()
    }
  }

  override fun setFrame(frame: Frame) {
    // The dialog owns the presented content's size; the placeholder stays hidden.
  }

  override fun appendChild(child: HybridViewSpec) {
    contentController.rootState.appendChild(child)
  }

  override fun insertBefore(child: HybridViewSpec, beforeChild: HybridViewSpec) {
    contentController.rootState.insertBefore(child, beforeChild)
  }

  override fun removeChild(child: HybridViewSpec) {
    contentController.rootState.removeChild(child)
  }

  private fun presentIfNeeded() {
    if (!wantsPresented || dialogFragment != null) return
    val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return
    val manager = activity.supportFragmentManager
    if (manager.isStateSaved) return
    val fragment: DialogFragment =
      if (presentation == "fullScreenModal") {
        FullScreenModalFragment().apply { owner = this@HybridModalScreen }
      } else {
        SheetModalFragment().apply { owner = this@HybridModalScreen }
      }
    dialogFragment = fragment
    fragment.showNow(manager, null)
  }

  internal fun handleUserDismissed(closed: DialogFragment) {
    if (dialogFragment !== closed) return
    dialogFragment = null
    // A theme switch, rotation or fold recreates the Activity and tears the dialog down with it.
    // The route is still open, so the placeholder presents it again in the new Activity.
    if (closed.activity?.isChangingConfigurations == true) return
    wantsPresented = false
    onDismiss?.callAndForget()
  }

  override fun onActivityAttached(activity: FragmentActivity) {
    mainHandler.post { presentIfNeeded() }
  }

  override fun onActivityDetached() {}

  init {
    nativeState.bind(this)
    AndroidHost.register(this)
    nativeState.view.visibility = View.GONE
    nativeState.view.addOnAttachStateChangeListener(
      object : View.OnAttachStateChangeListener {
        override fun onViewAttachedToWindow(v: View) {
          wantsPresented = true
          mainHandler.post { presentIfNeeded() }
        }

        override fun onViewDetachedFromWindow(v: View) {
          dismiss()
        }
      },
    )
  }

  companion object : HybridModalScreenSpec.Companion {
    private val mainHandler = Handler(Looper.getMainLooper())

    override fun constructor(): HybridModalScreen {
      val view = NitroViewGroup(AndroidHost.context)
      return HybridModalScreen(ViewState(view))
    }
  }
}

class SheetModalFragment : BottomSheetDialogFragment() {
  var owner: HybridModalScreen? = null
  private lateinit var contentContainer: FragmentContainerView

  override fun onCreateDialog(savedInstanceState: Bundle?): Dialog =
    GuardedSheetDialog(requireContext(), theme).apply {
      onDismissPrevented = owner?.onDismissPrevented
    }

  // The app's palette arrives from JS after the sheet is up again in a new Activity, and when the
  // theme changes under an open sheet; the surface and handle strip follow it.
  private val paletteListener: () -> Unit = { applyPalette() }

  private fun applyPalette() {
    val root = view ?: return
    val palette = AndroidNavigationChrome.paletteFor(root.context)
    root.setBackgroundColor(palette.screenBg)
    contentContainer.setBackgroundColor(palette.screenBg)
    dialog
      ?.findViewById<View>(com.google.android.material.R.id.design_bottom_sheet)
      ?.let(AndroidNavigationChrome::styleSheetSurface)
  }

  override fun onCreateView(
    inflater: LayoutInflater,
    container: ViewGroup?,
    savedInstanceState: Bundle?,
  ): View {
    val context = requireContext()
    val palette = AndroidNavigationChrome.paletteFor(context)
    val root = LinearLayout(context).apply {
      orientation = LinearLayout.VERTICAL
      setBackgroundColor(palette.screenBg)
      layoutParams = ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
      )
    }
    val handle = BottomSheetDragHandleView(context)
    root.addView(
      handle,
      LinearLayout.LayoutParams(
        ViewGroup.LayoutParams.WRAP_CONTENT,
        ViewGroup.LayoutParams.WRAP_CONTENT,
      ).apply {
        gravity = Gravity.CENTER_HORIZONTAL
        // The handle keeps its 48dp touch target, but the screen's header sits just under its pill.
        bottomMargin = -(AndroidNavigationChrome.SHEET_HANDLE_OVERLAP_DP * context.resources.displayMetrics.density).toInt()
      },
    )
    contentContainer = FragmentContainerView(context).apply {
      id = View.generateViewId()
      // Screens inside draw as part of the sheet: flat, without a page card or the status bar inset.
      tag = AndroidNavigationChrome.SHEET_CONTENT_TAG
      setBackgroundColor(palette.screenBg)
    }
    root.addView(
      contentContainer,
      LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f),
    )
    return root
  }

  override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
    super.onViewCreated(view, savedInstanceState)
    val child = owner?.contentController?.fragment ?: return
    if (!child.isAdded) {
      childFragmentManager.beginTransaction().add(contentContainer.id, child).commitNow()
    }
  }

  override fun onStop() {
    AndroidNavigationChrome.removeListener(paletteListener)
    super.onStop()
  }

  override fun onStart() {
    super.onStart()
    AndroidNavigationChrome.removeListener(paletteListener)
    AndroidNavigationChrome.addListener(paletteListener)
    val modal = owner ?: return
    val sheetDialog = dialog as? BottomSheetDialog ?: return
    val sheet = sheetDialog.findViewById<View>(com.google.android.material.R.id.design_bottom_sheet) ?: return
    // Material keeps an expanded sheet below the status bar, so heights are fractions of the space
    // under it; measured from the whole window, the sheet's bottom would hang off the screen.
    val decor = requireActivity().window.decorView
    val statusBar = ViewCompat.getRootWindowInsets(decor)?.getInsets(WindowInsetsCompat.Type.statusBars())?.top ?: 0
    val screenHeight = decor.height - statusBar
    val detents = modal.detents
    val maxFraction = detents.maxOrNull()?.coerceIn(0.45, 1.0) ?: 1.0
    val initialFraction = detents.minOrNull()?.coerceIn(0.45, maxFraction) ?: maxFraction
    val maxHeight = (screenHeight * maxFraction).toInt()
    val peekHeight = (screenHeight * initialFraction).toInt()
    sheet.layoutParams.height = maxHeight
    sheet.requestLayout()
    sheet.doOnNextLayout(AndroidNavigationChrome::styleSheetSurface)
    sheetDialog.behavior.peekHeight = peekHeight
    sheetDialog.behavior.state = if (detents.size > 1 && initialFraction < maxFraction) {
      BottomSheetBehavior.STATE_COLLAPSED
    } else {
      BottomSheetBehavior.STATE_EXPANDED
    }
  }

  override fun onCancel(dialog: DialogInterface) {
    super.onCancel(dialog)
    owner?.handleUserDismissed(this)
  }

  override fun onDismiss(dialog: DialogInterface) {
    super.onDismiss(dialog)
    owner?.handleUserDismissed(this)
  }
}

class FullScreenModalFragment : DialogFragment() {
  var owner: HybridModalScreen? = null
  private lateinit var contentContainer: FragmentContainerView

  override fun onCreateDialog(savedInstanceState: Bundle?): Dialog {
    // A navigation stack inside the modal takes Back from the dialog's dispatcher, which a plain
    // Dialog does not have.
    return ComponentDialog(
      requireContext(),
      android.R.style.Theme_DeviceDefault_NoActionBar_Fullscreen,
    )
  }

  override fun onCreateView(
    inflater: LayoutInflater,
    container: ViewGroup?,
    savedInstanceState: Bundle?,
  ): View {
    contentContainer = FragmentContainerView(requireContext()).apply {
      id = View.generateViewId()
      layoutParams = ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
      )
    }
    return contentContainer
  }

  override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
    super.onViewCreated(view, savedInstanceState)
    val child = owner?.contentController?.fragment ?: return
    if (!child.isAdded) {
      childFragmentManager.beginTransaction().add(contentContainer.id, child).commitNow()
    }
  }

  override fun onCancel(dialog: DialogInterface) {
    super.onCancel(dialog)
    owner?.handleUserDismissed(this)
  }

  override fun onDismiss(dialog: DialogInterface) {
    super.onDismiss(dialog)
    owner?.handleUserDismissed(this)
  }
}
