package expo.modules.t3nativecontrols

import android.content.Context
import android.view.ViewGroup
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.ExperimentalMaterial3ExpressiveApi
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.LoadingIndicator
import androidx.compose.runtime.BroadcastFrameClock
import androidx.compose.runtime.Recomposer
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.ComposeView
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.views.ExpoView
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

class T3LoadingIndicatorModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3LoadingIndicator")

    View(T3LoadingIndicatorView::class) {
      Prop("linear") { view: T3LoadingIndicatorView, value: Boolean -> view.linear = value }
      Prop("color") { view: T3LoadingIndicatorView, value: Int -> view.color = value }
      Prop("trackColor") { view: T3LoadingIndicatorView, value: Int -> view.trackColor = value }

      OnViewDidUpdateProps { view: T3LoadingIndicatorView -> view.applyProps() }
    }
  }
}

/**
 * Material's indeterminate indicators on a frame clock that ticks a few times a second, and not at
 * all while hidden or with animations off. On the window's clock they redraw on every refresh.
 */
@OptIn(ExperimentalMaterial3ExpressiveApi::class)
class T3LoadingIndicatorView(
  context: Context,
  appContext: AppContext
) : ExpoView(context, appContext) {
  override val shouldUseAndroidLayout = true

  var linear by mutableStateOf(false)
  var color by mutableStateOf(0)
  var trackColor by mutableStateOf(0)

  private val clock = BroadcastFrameClock()
  private var scope: CoroutineScope? = null
  private var shown = false
  private var running = false
  private val onScaleChange = { updateRunning() }

  private val advance = object : Runnable {
    override fun run() {
      clock.sendFrame(System.nanoTime())
      postDelayed(this, STEP_MS)
    }
  }

  private val content = ComposeView(context).apply {
    setContent {
      if (linear) {
        LinearProgressIndicator(
          modifier = Modifier.fillMaxWidth(),
          color = Color(color),
          trackColor = Color(trackColor)
        )
      } else {
        LoadingIndicator(modifier = Modifier.fillMaxSize(), color = Color(color))
      }
    }
  }

  init {
    addView(
      content,
      LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
    )
  }

  // Runs before the ComposeView attaches, so its composition starts on this clock.
  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    AnimatorScale.addListener(context, onScaleChange)
    val scope = MainScope().also { scope = it }
    val recomposer = Recomposer(scope.coroutineContext + AnimatorScale)
    scope.launch(clock) { recomposer.runRecomposeAndApplyChanges() }
    content.setParentCompositionContext(recomposer)
    requestLayout()
  }

  override fun onDetachedFromWindow() {
    AnimatorScale.removeListener(onScaleChange)
    shown = false
    updateRunning()
    scope?.cancel()
    scope = null
    super.onDetachedFromWindow()
  }

  // False when the app is in the background or the screen is covered.
  override fun onVisibilityAggregated(isVisible: Boolean) {
    super.onVisibilityAggregated(isVisible)
    shown = isVisible
    updateRunning()
  }

  // Fabric measures before attaching, when Compose has no recomposer yet.
  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    if (isAttachedToWindow) {
      super.onMeasure(widthMeasureSpec, heightMeasureSpec)
    } else {
      setMeasuredDimension(
        MeasureSpec.getSize(widthMeasureSpec),
        MeasureSpec.getSize(heightMeasureSpec)
      )
    }
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    if (isAttachedToWindow) super.onLayout(changed, left, top, right, bottom)
  }

  // A stopped clock would hold back a new color until the next tick.
  fun applyProps() {
    if (running) return
    Snapshot.sendApplyNotifications()
    clock.sendFrame(System.nanoTime())
  }

  private fun updateRunning() {
    val next = shown && AnimatorScale.animationsEnabled
    if (next == running) return
    running = next
    removeCallbacks(advance)
    if (next) post(advance)
  }

  private companion object {
    const val STEP_MS = 130L
  }
}
