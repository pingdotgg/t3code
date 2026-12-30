package com.margelo.nitro.app.t3uikit

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import android.os.Looper
import android.view.View
import android.widget.FrameLayout
import androidx.activity.result.ActivityResultRegistry
import androidx.activity.result.contract.ActivityResultContract
import androidx.activity.result.contract.ActivityResultContracts
import androidx.fragment.app.FragmentActivity
import com.facebook.jni.HybridData
import com.margelo.nitro.app.t3platform.HybridT3Platform
import com.margelo.nitro.app.t3platform.launchOneShotActivityResult
import com.margelo.nitro.app.t3platform.registerOneShotActivityResult
import com.margelo.nitro.app.t3voice.HybridT3Voice
import com.margelo.nitro.core.Promise
import com.margelo.nitro.renderer.AndroidHost
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.annotation.LooperMode

// In JVM unit tests libNitroCore isn't loaded, so back Promise's native methods with a future.
@Implements(Promise::class, isInAndroidSdk = false, callThroughByDefault = true)
class ShadowNitroPromise {
  private val future = CompletableFuture<Any?>()

  @Implementation
  fun initHybrid(): HybridData? = null

  @Implementation
  fun nativeResolve(result: Any?) {
    future.complete(result)
  }

  @Implementation
  fun nativeReject(error: Throwable) {
    future.completeExceptionally(error)
  }

  fun awaitResult(timeoutMs: Long = 5_000L): Any? = future.get(timeoutMs, TimeUnit.MILLISECONDS)

  fun isDone(): Boolean = future.isDone
}

class TestPickerActivity : FragmentActivity() {
  var throwOnLaunch: Throwable? = null
  val launchedRequestCodes = mutableListOf<Int>()

  @Deprecated("Overrides ComponentActivity activity launch hook for tests")
  override fun startActivityForResult(intent: Intent, requestCode: Int, options: Bundle?) {
    throwOnLaunch?.let { throw it }
    launchedRequestCodes.add(requestCode)
  }

  fun dispatchLastLaunchResult(resultCode: Int, data: Intent?) {
    val requestCode = launchedRequestCodes.removeAt(launchedRequestCodes.lastIndex)
    activityResultRegistry.dispatchResult(requestCode, resultCode, data)
  }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], shadows = [ShadowNitroPromise::class])
@LooperMode(LooperMode.Mode.PAUSED)
class ActivityResultRegistrationTest {
  private val controller = Robolectric.buildActivity(TestPickerActivity::class.java)
  private lateinit var activity: TestPickerActivity
  private lateinit var uiKit: HybridT3UIKit
  private lateinit var platform: HybridT3Platform
  private lateinit var voice: HybridT3Voice

  @Before
  fun setUp() {
    activity = controller.get()
    activity.setTheme(com.google.android.material.R.style.Theme_Material3_DayNight_NoActionBar)
    controller.setup()
    val root = FrameLayout(activity).apply { id = View.generateViewId() }
    activity.setContentView(root)
    shadowOf(activity.packageManager).setSystemFeature(PackageManager.FEATURE_CAMERA_ANY, true)
    AndroidHost.attach(activity) {}
    uiKit = HybridT3UIKit()
    platform = HybridT3Platform()
    voice = HybridT3Voice()
    drainMainLooper()
  }

  @After
  fun tearDown() {
    drainMainLooper()
    controller.pause()
    controller.stop()
    controller.destroy()
    AndroidHost.detach(activity, preserve = false)
  }

  private fun drainMainLooper() {
    shadowOf(Looper.getMainLooper()).idle()
  }

  private fun awaitLaunch(expectedCount: Int = 1) {
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
    while (activity.launchedRequestCodes.size < expectedCount && System.nanoTime() < deadline) {
      drainMainLooper()
      Thread.sleep(5)
    }
    assertTrue(
      "Expected at least $expectedCount launched activity result request(s), got ${activity.launchedRequestCodes.size}",
      activity.launchedRequestCodes.size >= expectedCount,
    )
  }

  private fun dispatchPermissionResult(rc: Int, perms: Array<String>, granted: Boolean) {
    // Activity.requestPermissions sets mHasCurrentPermissionsRequest until Activity.dispatchActivityResult
    // clears it; clear it here when driving onRequestPermissionsResult directly in Robolectric.
    runCatching {
      val field = Activity::class.java.getDeclaredField("mHasCurrentPermissionsRequest")
      field.isAccessible = true
      field.setBoolean(activity, false)
    }
    val grant = if (granted) PackageManager.PERMISSION_GRANTED else PackageManager.PERMISSION_DENIED
    activity.onRequestPermissionsResult(rc, perms, intArrayOf(grant))
  }

  private fun awaitPermissionLaunch(previousRequestCode: Int?): Pair<Int, Array<String>> {
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
    while (System.nanoTime() < deadline) {
      drainMainLooper()
      val req = shadowOf(activity).lastRequestedPermission
      if (req != null && req.requestCode != previousRequestCode) {
        return req.requestCode to req.requestedPermissions
      }
      Thread.sleep(5)
    }
    throw AssertionError("Expected permission request to be launched")
  }

  private fun <T> awaitPromise(promise: Promise<T>): T {
    val shadow = org.robolectric.shadow.api.Shadow.extract<ShadowNitroPromise>(promise)
    val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
    while (!shadow.isDone() && System.nanoTime() < deadline) {
      drainMainLooper()
      Thread.sleep(5)
    }
    @Suppress("UNCHECKED_CAST")
    return shadow.awaitResult() as T
  }

  private fun registryFieldMap(name: String): Map<*, *> {
    val field = ActivityResultRegistry::class.java.getDeclaredField(name)
    field.isAccessible = true
    return field.get(activity.activityResultRegistry) as Map<*, *>
  }

  private fun savedRegisteredKeys(): List<String> {
    val out = Bundle()
    activity.activityResultRegistry.onSaveInstanceState(out)
    return out.getStringArrayList("KEY_COMPONENT_ACTIVITY_REGISTERED_KEYS") ?: emptyList()
  }

  private fun assertNoLeakedRegistrations(prefix: String) {
    drainMainLooper()
    val leakedCallbacks = registryFieldMap("keyToCallback").keys.filter { it.toString().startsWith(prefix) }
    val leakedKeyToRc = registryFieldMap("keyToRc").keys.filter { it.toString().startsWith(prefix) }
    val leakedRcToKey = registryFieldMap("rcToKey").values.filter { it.toString().startsWith(prefix) }
    val leakedSavedKeys = savedRegisteredKeys().filter { it.startsWith(prefix) }
    assertEquals("keyToCallback leaked for $prefix", emptyList<Any>(), leakedCallbacks)
    assertEquals("keyToRc leaked for $prefix", emptyList<Any>(), leakedKeyToRc)
    assertEquals("rcToKey leaked for $prefix", emptyList<Any>(), leakedRcToKey)
    assertEquals("savedInstanceState keys leaked for $prefix", emptyList<String>(), leakedSavedKeys)
  }

  private fun pickerOptions(limit: Double) = AttachmentPickerOptions(
    selectionLimit = limit,
    includeVideos = false,
    maxImageBytes = 5_000_000.0,
    maxImageEdge = 2048.0,
    imageMimeTypes = arrayOf("image/jpeg", "image/png"),
    maxVideoBytes = 0.0,
    shutterLabel = "Take photo",
    recordingLabel = "Recording",
    startVideoLabel = "Start video",
    stopVideoLabel = "Stop video",
  )

  @Test
  fun pickMediaSingleAndMultiUnregisterAfterCancelAndComplete() {
    repeat(3) {
      val singlePromise = uiKit.pickMedia(pickerOptions(limit = 1.0))
      awaitLaunch()
      activity.dispatchLastLaunchResult(Activity.RESULT_CANCELED, null)
      val singleResult = awaitPromise(singlePromise)
      assertEquals(0, singleResult.attachments.size)
    }
    assertNoLeakedRegistrations("t3_uikit_media_")

    repeat(3) {
      val multiPromise = uiKit.pickMedia(pickerOptions(limit = 4.0))
      awaitLaunch()
      val intent = Intent().apply { data = Uri.parse("content://invalid/photo.jpg") }
      activity.dispatchLastLaunchResult(Activity.RESULT_OK, intent)
      awaitPromise(multiPromise)
    }
    assertNoLeakedRegistrations("t3_uikit_media_")
  }

  @Test
  fun pickDocumentsUnregistersAfterCancelAndComplete() {
    repeat(3) {
      val promise = uiKit.pickDocuments(pickerOptions(limit = 4.0))
      awaitLaunch()
      activity.dispatchLastLaunchResult(Activity.RESULT_CANCELED, null)
      val result = awaitPromise(promise)
      assertEquals(0, result.attachments.size)
    }
    assertNoLeakedRegistrations("t3_uikit_docs_")
  }

  @Test
  fun requestCameraPermissionUnregistersAfterDenyAndGrant() {
    var lastRc: Int? = null
    repeat(2) {
      val promise = uiKit.requestCameraPermission()
      val (rc, perms) = awaitPermissionLaunch(lastRc)
      lastRc = rc
      dispatchPermissionResult(rc, perms, granted = false)
      assertFalse(awaitPromise(promise))
    }
    val grantPromise = uiKit.requestCameraPermission()
    val (rc, perms) = awaitPermissionLaunch(lastRc)
    dispatchPermissionResult(rc, perms, granted = true)
    assertTrue(awaitPromise(grantPromise))
    assertNoLeakedRegistrations("t3_uikit_camera_")
  }

  @Test
  fun requestNotificationPermissionUnregistersAfterResult() {
    var lastRc: Int? = null
    repeat(3) {
      val promise = platform.requestNotificationPermission()
      val (rc, perms) = awaitPermissionLaunch(lastRc)
      lastRc = rc
      dispatchPermissionResult(rc, perms, granted = false)
      awaitPromise(promise)
    }
    assertNoLeakedRegistrations("t3_platform_notif_")
  }

  @Test
  fun requestMicrophonePermissionUnregistersFullyAfterResult() {
    var lastRc: Int? = null
    repeat(3) {
      val promise = voice.requestMicrophonePermission()
      val (rc, perms) = awaitPermissionLaunch(lastRc)
      lastRc = rc
      dispatchPermissionResult(rc, perms, granted = false)
      assertFalse(awaitPromise(promise))
    }
    assertNoLeakedRegistrations("t3-voice-mic-")
  }

  @Test
  fun registerOneShotActivityResultUnregistersFullyForComposerCameraMic() {
    var lastRc: Int? = null
    val results = mutableListOf<Boolean>()
    repeat(3) {
      val launcher = registerOneShotActivityResult(
        activity,
        "t3_camera_mic_",
        ActivityResultContracts.RequestPermission(),
      ) { granted -> results.add(granted) }
      launcher.launch(android.Manifest.permission.RECORD_AUDIO)
      val (rc, perms) = awaitPermissionLaunch(lastRc)
      lastRc = rc
      dispatchPermissionResult(rc, perms, granted = false)
    }
    assertEquals(listOf(false, false, false), results)
    assertNoLeakedRegistrations("t3_camera_mic_")
  }

  @Test
  fun launchFailureUnregistersAndPropagatesOrFallsBackWithoutCrashingMainThread() {
    activity.throwOnLaunch = ActivityNotFoundException("No picker activity")

    val mediaPromise = uiKit.pickMedia(pickerOptions(limit = 1.0))
    val mediaError = runCatching { awaitPromise(mediaPromise) }.exceptionOrNull()
    assertTrue(
      "pickMedia should reject on launch failure",
      mediaError?.cause is ActivityNotFoundException || mediaError is ActivityNotFoundException,
    )
    assertNoLeakedRegistrations("t3_uikit_media_")

    val docsPromise = uiKit.pickDocuments(pickerOptions(limit = 2.0))
    val docsError = runCatching { awaitPromise(docsPromise) }.exceptionOrNull()
    assertTrue(
      "pickDocuments should reject on launch failure",
      docsError?.cause is ActivityNotFoundException || docsError is ActivityNotFoundException,
    )
    assertNoLeakedRegistrations("t3_uikit_docs_")

    val throwingContract = object : ActivityResultContract<String, Boolean>() {
      override fun createIntent(context: Context, input: String): Intent =
        throw ActivityNotFoundException("No handler for $input")
      override fun parseResult(resultCode: Int, intent: Intent?): Boolean = false
    }
    val fallbackPromise = Promise.async {
      launchOneShotActivityResult(
        keyPrefix = "t3_test_fallback_",
        contract = throwingContract,
        input = "perm",
        onNoActivity = { false },
        onLaunchError = { false },
        transform = { it },
      )
    }
    assertFalse(awaitPromise(fallbackPromise))
    assertNoLeakedRegistrations("t3_test_fallback_")
  }

  @Test
  fun cancelledCoroutineBeforeAndAfterLaunchLeavesNoCallbacks() {
    val scope = CoroutineScope(Dispatchers.Default)
    try {
      // Cancelled before main looper executes the posted registration: nothing registered at all.
      val preCancelled = scope.launch {
        launchOneShotActivityResult(
          keyPrefix = "t3_test_pre_cancel_",
          contract = ActivityResultContracts.OpenMultipleDocuments(),
          input = arrayOf("*/*"),
          onNoActivity = { emptyList<Uri>() },
          transform = { it },
        )
      }
      preCancelled.cancel(CancellationException("cancelled before post"))
      drainMainLooper()
      assertNoLeakedRegistrations("t3_test_pre_cancel_")

      // Cancelled while picker is open: callback entry is dropped immediately.
      val midCancelled = scope.launch {
        launchOneShotActivityResult(
          keyPrefix = "t3_test_mid_cancel_",
          contract = ActivityResultContracts.OpenMultipleDocuments(),
          input = arrayOf("*/*"),
          onNoActivity = { emptyList<Uri>() },
          transform = { it },
        )
      }
      awaitLaunch()
      midCancelled.cancel(CancellationException("cancelled while open"))
      drainMainLooper()
      val leakedCallbacks = registryFieldMap("keyToCallback").keys.filter {
        it.toString().startsWith("t3_test_mid_cancel_")
      }
      assertEquals(emptyList<Any>(), leakedCallbacks)
    } finally {
      scope.cancel()
    }
  }
}
