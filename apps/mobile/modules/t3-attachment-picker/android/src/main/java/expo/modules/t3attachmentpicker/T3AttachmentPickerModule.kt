package expo.modules.t3attachmentpicker

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import expo.modules.interfaces.permissions.PermissionsResponse
import expo.modules.interfaces.permissions.PermissionsResponseListener
import expo.modules.interfaces.permissions.PermissionsStatus
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlin.coroutines.resume
import kotlinx.coroutines.suspendCancellableCoroutine

class T3AttachmentPickerModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  override fun definition() = ModuleDefinition {
    Name("T3AttachmentPicker")

    Events("onCameraState")

    OnStartObserving("onCameraState") {
      T3AttachmentCamera.observe { sendEvent("onCameraState", it) }
    }
    OnStopObserving("onCameraState") {
      T3AttachmentCamera.observe(null)
    }
    OnDestroy {
      T3AttachmentCamera.observe(null)
      T3AttachmentCamera.stop()
      T3AttachmentDocumentScanner.cancelPending()
    }

    AsyncFunction("getAccessAsync").Coroutine<Map<String, String>> {
      mapOf("photos" to "unavailable", "camera" to cameraAccess(ask = false))
    }
    AsyncFunction("requestCameraAccessAsync").Coroutine<String> {
      cameraAccess(ask = true)
    }

    Function("startCamera") { position: String ->
      T3AttachmentCamera.start(context, position) { appContext.currentActivity }
    }
    Function("stopCamera") {
      T3AttachmentCamera.stop()
    }
    AsyncFunction("takePhotoAsync").Coroutine<Map<String, Any>> {
      T3AttachmentCamera.takePhoto(context)
    }

    Function("isDocumentScannerSupported") {
      T3AttachmentDocumentScanner.isSupported(context)
    }
    AsyncFunction("isDocumentScannerSupportedAsync") {
      T3AttachmentDocumentScanner.isSupported(context)
    }
    AsyncFunction("scanDocumentAsync") Coroutine { options: T3ScanDocumentOptions? ->
      T3AttachmentDocumentScanner.scan(appContext.throwingActivity, context, options)
    }
    OnActivityResult { _, payload ->
      T3AttachmentDocumentScanner.onActivityResult(payload)
    }

    AsyncFunction("whenSystemPickerClosedAsync") { }

    View(T3CameraPreviewView::class) {
      Name("CameraPreview")
    }
  }

  private suspend fun cameraAccess(ask: Boolean): String {
    val manager = appContext.permissions
    if (manager == null ||
      !context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY) ||
      !manager.isPermissionPresentInManifest(Manifest.permission.CAMERA)
    ) {
      return "unavailable"
    }
    val answer = suspendCancellableCoroutine<PermissionsResponse?> { continuation ->
      val listener =
        PermissionsResponseListener { continuation.resume(it[Manifest.permission.CAMERA]) }
      if (ask) {
        manager.askForPermissions(listener, Manifest.permission.CAMERA)
      } else {
        manager.getPermissions(listener, Manifest.permission.CAMERA)
      }
    }
    return when (answer?.status) {
      PermissionsStatus.GRANTED -> "granted"
      PermissionsStatus.UNDETERMINED -> "undetermined"
      else -> "denied"
    }
  }
}
