package expo.modules.t3screenrecording

import org.junit.Assert.assertEquals
import org.junit.Test

class CaptureSizeTest {
  @Test
  fun scalesTheShortSideTo720KeepingTheAspectRatio() {
    assertEquals(CaptureSize(720, 1600), captureSize(1080, 2400))
    assertEquals(CaptureSize(1600, 720), captureSize(2400, 1080))
  }

  @Test
  fun keepsSmallScreensAndRoundsToEvenSides() {
    assertEquals(CaptureSize(480, 800), captureSize(480, 800))
    assertEquals(CaptureSize(720, 1558), captureSize(1440, 3117))
    assertEquals(CaptureSize(600, 1022), captureSize(601, 1023))
  }

  @Test
  fun stopsBeforeTheAttachmentLimit() {
    val limit = 50L * 1024 * 1024
    assertEquals(limit - limit / 50, recordingSizeLimit(limit))
    assertEquals(1024L * 1024 - 256 * 1024, recordingSizeLimit(1024L * 1024))
    assertEquals(50L, recordingSizeLimit(100L))
  }
}
