package expo.modules.t3screenrecording

import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

private const val MAX_SHORT_SIDE = 720
private const val MIN_SIZE_MARGIN = 256L * 1024

internal data class CaptureSize(val width: Int, val height: Int)

/** Scales the screen so its short side is at most 720 px, keeping the aspect ratio. H.264 needs even sides. */
internal fun captureSize(screenWidth: Int, screenHeight: Int): CaptureSize {
  val shortSide = min(screenWidth, screenHeight)
  val scale = if (shortSide > MAX_SHORT_SIDE) MAX_SHORT_SIDE.toDouble() / shortSide else 1.0
  return CaptureSize(evenSide(screenWidth * scale), evenSide(screenHeight * scale))
}

private fun evenSide(value: Double): Int = max(2, value.roundToInt() / 2 * 2)

/** MediaRecorder overshoots its limit by the final buffers and the MP4 index, so stop a little early. */
internal fun recordingSizeLimit(maxBytes: Long): Long =
  max(maxBytes / 2, maxBytes - max(maxBytes / 50, MIN_SIZE_MARGIN))
