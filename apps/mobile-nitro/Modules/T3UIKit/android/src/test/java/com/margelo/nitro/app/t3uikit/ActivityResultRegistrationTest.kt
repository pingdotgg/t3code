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
import androidx.core.content.FileProvider
import androidx.fragment.app.FragmentActivity
import com.facebook.jni.HybridData
import com.margelo.nitro.app.t3platform.HybridT3Platform
import com.margelo.nitro.app.t3platform.launchOneShotActivityResult
import com.margelo.nitro.app.t3platform.registerOneShotActivityResult
import com.margelo.nitro.app.t3voice.HybridT3Voice
import com.margelo.nitro.core.Promise
import com.margelo.nitro.renderer.AndroidHost
import java.io.File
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
import org.robolectric.annotation.ClassName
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

  @Implementation
  fun addOnResolvedListener(
    @ClassName("com.margelo.nitro.core.Promise\$OnResolvedCallback") callback: Any,
  ) {
    future.thenAccept { result ->
      val method = callback.javaClass.getDeclaredMethod("onResolved", Any::class.java)
      method.isAccessible = true
      method.invoke(callback, result)
    }
  }

  @Implementation
  fun addOnRejectedListener(
    @ClassName("com.margelo.nitro.core.Promise\$OnRejectedCallback") callback: Any,
  ) {
    future.exceptionally { error ->
      val cause = if (error is java.util.concurrent.CompletionException && error.cause != null) error.cause!! else error
      val method = callback.javaClass.getDeclaredMethod("onRejected", Throwable::class.java)
      method.isAccessible = true
      method.invoke(callback, cause)
      null
    }
  }

  fun awaitResult(timeoutMs: Long = 5_000L): Any? = future.get(timeoutMs, TimeUnit.MILLISECONDS)

  fun isDone(): Boolean = future.isDone
}

@Implements(FileProvider::class, isInAndroidSdk = false)
class ShadowFileProvider {
  companion object {
    @JvmStatic
    @Implementation
    fun getUriForFile(context: Context, authority: String, file: File): Uri = Uri.fromFile(file)
  }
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
@Config(sdk = [34], shadows = [ShadowNitroPromise::class, ShadowFileProvider::class])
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
    drainMainLooper()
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

  private fun registryFieldMap(name: String, target: FragmentActivity = activity): Map<*, *> {
    val field = ActivityResultRegistry::class.java.getDeclaredField(name)
    field.isAccessible = true
    return field.get(target.activityResultRegistry) as Map<*, *>
  }

  private fun savedRegisteredKeys(target: FragmentActivity = activity): List<String> {
    val out = Bundle()
    target.activityResultRegistry.onSaveInstanceState(out)
    return out.getStringArrayList("KEY_COMPONENT_ACTIVITY_REGISTERED_KEYS") ?: emptyList()
  }

  private fun assertNoLeakedRegistrations(prefix: String, target: FragmentActivity = activity) {
    drainMainLooper()
    val leakedCallbacks = registryFieldMap("keyToCallback", target).keys.filter { it.toString().startsWith(prefix) }
    val leakedKeyToRc = registryFieldMap("keyToRc", target).keys.filter { it.toString().startsWith(prefix) }
    val leakedRcToKey = registryFieldMap("rcToKey", target).values.filter { it.toString().startsWith(prefix) }
    val leakedSavedKeys = savedRegisteredKeys(target).filter { it.startsWith(prefix) }
    assertEquals("keyToCallback leaked for $prefix", emptyList<Any>(), leakedCallbacks)
    assertEquals("keyToRc leaked for $prefix", emptyList<Any>(), leakedKeyToRc)
    assertEquals("rcToKey leaked for $prefix", emptyList<Any>(), leakedRcToKey)
    assertEquals("savedInstanceState keys leaked for $prefix", emptyList<String>(), leakedSavedKeys)
  }

  private fun recreateHostActivity(): Pair<org.robolectric.android.controller.ActivityController<TestPickerActivity>, TestPickerActivity> {
    val savedRegistryState = Bundle()
    activity.activityResultRegistry.onSaveInstanceState(savedRegistryState)
    AndroidHost.detach(activity, preserve = true)

    val nextController = Robolectric.buildActivity(TestPickerActivity::class.java)
    val nextActivity = nextController.get()
    nextActivity.setTheme(com.google.android.material.R.style.Theme_Material3_DayNight_NoActionBar)
    nextController.setup()
    nextActivity.setContentView(FrameLayout(nextActivity).apply { id = View.generateViewId() })
    shadowOf(nextActivity.packageManager).setSystemFeature(PackageManager.FEATURE_CAMERA_ANY, true)
    nextActivity.activityResultRegistry.onRestoreInstanceState(savedRegistryState)
    return nextController to nextActivity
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
  fun takePhotoUnregistersFullyAfterCancelAndComplete() {
    shadowOf(activity.application).grantPermissions(android.Manifest.permission.CAMERA)
    repeat(3) {
      val promise = uiKit.takePhoto(pickerOptions(limit = 1.0))
      awaitLaunch()
      activity.dispatchLastLaunchResult(Activity.RESULT_CANCELED, null)
      val result = awaitPromise(promise)
      assertEquals(0, result.attachments.size)
    }
    assertNoLeakedRegistrations("t3_uikit_camera_photo_")

    val okPromise = uiKit.takePhoto(pickerOptions(limit = 1.0))
    awaitLaunch()
    activity.dispatchLastLaunchResult(Activity.RESULT_OK, null)
    val okResult = awaitPromise(okPromise)
    assertEquals(0, okResult.attachments.size)
    assertNoLeakedRegistrations("t3_uikit_camera_photo_")
  }

  @Test
  fun composerCameraMicCancelWhileInFlightCleansUpRegistryWhenPermissionReturns() {
    val completions = mutableListOf<Result<File?>>()
    val photo = File(activity.cacheDir, "composer-stop-photo.jpg")
    val video = File(activity.cacheDir, "composer-stop-video.mp4")
    val camera = ComposerCamera(
      activity = activity,
      options = pickerOptions(limit = 1.0),
      cancelTitle = "Cancel",
      photo = photo,
      video = video,
    ) { result -> completions.add(result) }

    // Transition ComposerCamera to Phase.Pressed, then dispatch Event.RequestMic to launch the
    // RECORD_AUDIO permission request.
    val phaseClass = Class.forName("com.margelo.nitro.app.t3uikit.ComposerCamera\$Phase")
    val eventClass = Class.forName("com.margelo.nitro.app.t3uikit.ComposerCamera\$Event")
    val pressedPhase = phaseClass.enumConstants!!.first { it.toString() == "Pressed" }
    val requestMicEvent = eventClass.enumConstants!!.first { it.toString() == "RequestMic" }
    val phaseField = ComposerCamera::class.java.getDeclaredField("phase").apply { isAccessible = true }
    phaseField.set(camera, pressedPhase)
    val dispatchMethod = ComposerCamera::class.java.getDeclaredMethod("dispatch", eventClass, Result::class.java)
      .apply { isAccessible = true }
    dispatchMethod.invoke(camera, requestMicEvent, null)

    val (rc, perms) = awaitPermissionLaunch(null)

    // Stop the ComposerCamera while the system RECORD_AUDIO dialog is still in flight.
    camera.onStop(activity)
    drainMainLooper()
    assertEquals(1, completions.size)
    assertEquals(Result.success<File?>(null), completions.single())

    // When the permission dialog returns, ComposerCamera must not receive a second completion and
    // keyToCallback/keyToRc/rcToKey/savedInstanceState must all be completely purged.
    dispatchPermissionResult(rc, perms, granted = false)
    assertEquals(1, completions.size)
    assertNoLeakedRegistrations("t3_camera_mic_")
  }

  @Test
  fun takePhotoSurvivesActivityRecreationAndUnregistersFully() {
    shadowOf(activity.application).grantPermissions(android.Manifest.permission.CAMERA)
    val promise = uiKit.takePhoto(pickerOptions(limit = 1.0))
    awaitLaunch()
    val rc = activity.launchedRequestCodes.removeAt(activity.launchedRequestCodes.lastIndex)

    val (controller2, activity2) = recreateHostActivity()
    try {
      AndroidHost.attach(activity2) {}
      drainMainLooper()
      activity2.activityResultRegistry.dispatchResult(rc, Activity.RESULT_CANCELED, null)
      val result = awaitPromise(promise)
      assertEquals(0, result.attachments.size)
      assertNoLeakedRegistrations("t3_uikit_camera_photo_", activity2)
    } finally {
      AndroidHost.detach(activity2, preserve = false)
      controller2.pause()
      controller2.stop()
      controller2.destroy()
      AndroidHost.attach(activity) {}
    }
  }

  @Test
  fun oneShotRequestSurvivesActivityRecreationBeforeAndAfterResultDelivery() {
    // Case 1: Activity recreates and re-attaches before the picker returns.
    val docsPromise = Promise.async {
      launchOneShotActivityResult(
        keyPrefix = "t3_uikit_recreate_after_",
        contract = ActivityResultContracts.OpenMultipleDocuments(),
        input = arrayOf("*/*"),
        onNoActivity = { emptyList<Uri>() },
        transform = { it },
      )
    }
    awaitLaunch()
    val rc1 = activity.launchedRequestCodes.removeAt(activity.launchedRequestCodes.lastIndex)
    val (controller2, activity2) = recreateHostActivity()
    try {
      AndroidHost.attach(activity2) {}
      drainMainLooper()
      val expectedUri = Uri.parse("content://example/recreated-after.txt")
      activity2.activityResultRegistry.dispatchResult(rc1, Activity.RESULT_OK, Intent().apply { data = expectedUri })
      assertEquals(listOf(expectedUri), awaitPromise(docsPromise))
      assertNoLeakedRegistrations("t3_uikit_recreate_after_", activity2)

      // Case 2: Result arrives on the recreated Activity BEFORE AndroidHost.attach(activity3)
      // runs (stored in pendingResults until re-registration).
      val pendingPromise = Promise.async {
        launchOneShotActivityResult(
          keyPrefix = "t3_uikit_recreate_pending_",
          contract = ActivityResultContracts.OpenMultipleDocuments(),
          input = arrayOf("*/*"),
          onNoActivity = { emptyList<Uri>() },
          transform = { it },
        )
      }
      val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5)
      while (activity2.launchedRequestCodes.isEmpty() && System.nanoTime() < deadline) {
        drainMainLooper()
        Thread.sleep(5)
      }
      assertTrue(activity2.launchedRequestCodes.isNotEmpty())
      val rc2 = activity2.launchedRequestCodes.removeAt(activity2.launchedRequestCodes.lastIndex)

      val savedState2 = Bundle()
      activity2.activityResultRegistry.onSaveInstanceState(savedState2)
      AndroidHost.detach(activity2, preserve = true)

      val controller3 = Robolectric.buildActivity(TestPickerActivity::class.java)
      val activity3 = controller3.get()
      activity3.setTheme(com.google.android.material.R.style.Theme_Material3_DayNight_NoActionBar)
      controller3.setup()
      activity3.setContentView(FrameLayout(activity3).apply { id = View.generateViewId() })
      activity3.activityResultRegistry.onRestoreInstanceState(savedState2)
      try {
        val pendingUri = Uri.parse("content://example/recreated-pending.txt")
        // Dispatch BEFORE AndroidHost.attach(activity3): stored in pendingResults.
        activity3.activityResultRegistry.dispatchResult(rc2, Activity.RESULT_OK, Intent().apply { data = pendingUri })
        AndroidHost.attach(activity3) {}
        drainMainLooper()
        assertEquals(listOf(pendingUri), awaitPromise(pendingPromise))
        val leakedCallbacks = registryFieldMap("keyToCallback", activity3).keys.filter {
          it.toString().startsWith("t3_uikit_recreate_pending_")
        }
        assertEquals(emptyList<Any>(), leakedCallbacks)
      } finally {
        AndroidHost.detach(activity3, preserve = false)
        controller3.pause()
        controller3.stop()
        controller3.destroy()
      }
    } finally {
      AndroidHost.detach(activity2, preserve = false)
      controller2.pause()
      controller2.stop()
      controller2.destroy()
      AndroidHost.attach(activity) {}
    }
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

      // Cancelled while picker is open: once the picker returns, every registry entry is purged.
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
      activity.dispatchLastLaunchResult(Activity.RESULT_CANCELED, null)
      assertNoLeakedRegistrations("t3_test_mid_cancel_")
    } finally {
      scope.cancel()
    }
  }
}
