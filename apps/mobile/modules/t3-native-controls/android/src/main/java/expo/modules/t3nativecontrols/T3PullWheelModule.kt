package expo.modules.t3nativecontrols

import android.content.Context
import android.view.ViewGroup
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.ComposeView
import androidx.compose.ui.platform.ViewCompositionStrategy
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.views.ExpoView

class T3PullWheelModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("T3PullWheel")
    View(T3PullWheelView::class) {
      Prop("icons") { view: T3PullWheelView, value: List<String> -> view.icons = value }
      Prop("labels") { view: T3PullWheelView, value: List<String> -> view.labels = value }
      Prop("enabledMask") { view: T3PullWheelView, value: Int -> view.enabledMask = value }
      Prop("toneColors") { view: T3PullWheelView, value: List<Int> -> view.toneColors = value }
      Prop("onToneColors") { view: T3PullWheelView, value: List<Int> ->
        view.onToneColors = value
      }
      Prop("containerColor") { view: T3PullWheelView, value: Int -> view.containerColor = value }
      Prop("indicatorColor") { view: T3PullWheelView, value: Int -> view.indicatorColor = value }
      Prop("selectedColor") { view: T3PullWheelView, value: Int -> view.selectedColor = value }
      Prop("unselectedColor") { view: T3PullWheelView, value: Int ->
        view.unselectedColor = value
      }
      Prop("iconScale") { view: T3PullWheelView, value: Float -> view.iconScale = value }
      Prop("stage") { view: T3PullWheelView, value: Int -> view.stage = value }
      Prop("selected") { view: T3PullWheelView, value: Int -> view.selected = value }
      Prop("armed") { view: T3PullWheelView, value: Boolean -> view.armed = value }
    }
  }
}

class T3PullWheelView(
  context: Context,
  appContext: AppContext
) : ExpoView(context, appContext) {
  override val shouldUseAndroidLayout = true

  var icons by mutableStateOf(emptyList<String>())
  var labels by mutableStateOf(emptyList<String>())
  var enabledMask by mutableIntStateOf(0)
  var toneColors by mutableStateOf(emptyList<Int>())
  var onToneColors by mutableStateOf(emptyList<Int>())
  var containerColor by mutableIntStateOf(0)
  var indicatorColor by mutableIntStateOf(0)
  var selectedColor by mutableIntStateOf(0)
  var unselectedColor by mutableIntStateOf(0)
  var iconScale by mutableFloatStateOf(1f)
  var stage by mutableIntStateOf(STAGE_HIDDEN)
  var selected by mutableIntStateOf(-1)
  var armed by mutableStateOf(false)

  override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
    if (!isAttachedToWindow) {
      setMeasuredDimension(
        MeasureSpec.getSize(widthMeasureSpec),
        MeasureSpec.getSize(heightMeasureSpec)
      )
      return
    }
    super.onMeasure(widthMeasureSpec, heightMeasureSpec)
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    if (isAttachedToWindow) super.onLayout(changed, left, top, right, bottom)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    requestLayout()
  }

  init {
    clipChildren = false
    clipToPadding = false
    addView(
      ComposeView(context).apply {
        clipChildren = false
        setViewCompositionStrategy(
          ViewCompositionStrategy.DisposeOnDetachedFromWindowOrReleasedFromPool
        )
        setContent { MaterialTheme { wheel() } }
      },
      LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
    )
  }

  @Composable
  private fun wheel() {
    val scale by animateFloatAsState(
      targetValue = when (stage) {
        STAGE_OPEN -> 1f
        STAGE_EMERGING -> 0.9f
        else -> 0.8f
      },
      animationSpec = MaterialTheme.motionScheme.defaultSpatialSpec(),
    )
    Surface(
      modifier = Modifier
        .fillMaxSize()
        .padding(SHADOW_ROOM)
        .graphicsLayer {
          scaleX = scale
          scaleY = scale
          transformOrigin = TransformOrigin(0.5f, 1f)
        },
      shape = CircleShape,
      color = Color(containerColor),
      shadowElevation = 6.dp,
    ) {
      Row(Modifier.fillMaxSize(), verticalAlignment = Alignment.CenterVertically) {
        icons.forEachIndexed { index, icon -> slot(index, icon) }
      }
    }
  }

  @Composable
  private fun RowScope.slot(index: Int, icon: String) {
    val enabled = (enabledMask and (1 shl index)) != 0
    val picked = stage == STAGE_OPEN && selected == index
    val lit = picked && armed && enabled
    val neutral = Color(indicatorColor)
    val indicator by animateColorAsState(
      targetValue = when {
        lit -> Color(toneColors.getOrElse(index) { indicatorColor })
        picked -> neutral
        else -> neutral.copy(alpha = 0f)
      },
      animationSpec = MaterialTheme.motionScheme.fastEffectsSpec(),
    )
    val tint by animateColorAsState(
      targetValue = Color(
        when {
          lit -> onToneColors.getOrElse(index) { selectedColor }
          picked -> selectedColor
          else -> unselectedColor
        }
      ),
      animationSpec = MaterialTheme.motionScheme.fastEffectsSpec(),
    )
    val grow by animateFloatAsState(
      targetValue = if (picked) 1f else INDICATOR_REST_SCALE,
      animationSpec = MaterialTheme.motionScheme.fastSpatialSpec(),
    )
    Box(
      modifier = Modifier
        .weight(1f)
        .fillMaxHeight()
        .alpha(if (enabled) 1f else DISABLED_ALPHA)
        .padding(4.dp),
      contentAlignment = Alignment.Center,
    ) {
      Box(
        Modifier
          .matchParentSize()
          .graphicsLayer {
            scaleX = grow
            scaleY = grow
          }
          .background(indicator, CircleShape)
      )
      Column(
        Modifier.padding(horizontal = LABEL_INSET),
        horizontalAlignment = Alignment.CenterHorizontally,
      ) {
        iconRes(icon)?.let { res ->
          Icon(
            painterResource(res),
            contentDescription = null,
            modifier = Modifier.size(ICON_SIZE * iconScale),
            tint = tint,
          )
        }
        Text(
          labels.getOrElse(index) { "" },
          Modifier.padding(top = LABEL_GAP),
          color = tint,
          style = MaterialTheme.typography.labelMedium,
          fontSize = (LABEL_SIZE * iconScale).sp,
          maxLines = 1,
          overflow = TextOverflow.Ellipsis,
        )
      }
    }
  }

  private fun iconRes(icon: String) = when (icon) {
    "checkmark" -> R.drawable.t3_pull_settle
    "square.and.pencil" -> R.drawable.t3_new_thread
    "clock" -> R.drawable.t3_pull_snooze
    "archivebox" -> R.drawable.t3_pull_archive
    "pin" -> R.drawable.t3_pull_pin
    "pin.slash" -> R.drawable.t3_pull_unpin
    "bubble.left.and.bubble.right" -> R.drawable.t3_pull_side_chat
    "arrow.triangle.branch" -> R.drawable.t3_pull_fork
    "arrow.forward.circle" -> R.drawable.t3_pull_next_thread
    else -> null
  }

  private companion object {
    const val STAGE_HIDDEN = 0
    const val STAGE_EMERGING = 1
    const val STAGE_OPEN = 2
    const val DISABLED_ALPHA = 0.38f
    const val INDICATOR_REST_SCALE = 0.7f
    const val LABEL_SIZE = 12f
    val SHADOW_ROOM = 8.dp
    val ICON_SIZE = 24.dp
    val LABEL_INSET = 4.dp
    val LABEL_GAP = 2.dp
  }
}
