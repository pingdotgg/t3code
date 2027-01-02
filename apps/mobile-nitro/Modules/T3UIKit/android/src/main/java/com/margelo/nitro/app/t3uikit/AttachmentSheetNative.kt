package com.margelo.nitro.app.t3uikit

import android.app.Activity
import android.app.ActivityManager
import android.content.Context
import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.CameraState
import androidx.camera.core.ImageCapture
import androidx.camera.core.ImageCaptureException
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.LifecycleOwner
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailability
import com.google.mlkit.vision.documentscanner.GmsDocumentScannerOptions
import com.google.mlkit.vision.documentscanner.GmsDocumentScanning
import com.google.mlkit.vision.documentscanner.GmsDocumentScanningResult
import com.margelo.nitro.renderer.AndroidHost
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ExecutionException
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

internal object T3NitroAttachmentCamera {
    private val main = Handler(Looper.getMainLooper())

    @Volatile private var listener: ((AttachmentCameraState) -> Unit)? = null
    private var isWanted = false
    private var position = "back"
    private var provider: ProcessCameraProvider? = null
    private var camera: Camera? = null
    private var preview: Preview? = null
    private var capture: ImageCapture? = null
    private var view: PreviewView? = null

    fun start(
        context: Context,
        position: String,
        onState: (AttachmentCameraState) -> Unit,
    ) {
        listener = onState
        main.post {
            isWanted = true
            this.position = position
            publish("starting")
            val future = ProcessCameraProvider.getInstance(context)
            future.addListener(
                {
                    try {
                        provider = future.get()
                        val activity = runCatching { AndroidHost.activity }.getOrNull()
                        if (isWanted && activity != null) bind(activity)
                    } catch (error: ExecutionException) {
                        publish("failed", error.cause?.message ?: error.message ?: "The camera did not start.")
                    } catch (error: InterruptedException) {
                        Thread.currentThread().interrupt()
                        publish("failed", error.message ?: "The camera did not start.")
                    } catch (error: IllegalStateException) {
                        publish("failed", error.message ?: "The camera did not start.")
                    } catch (error: IllegalArgumentException) {
                        publish("failed", error.message ?: "The camera did not start.")
                    } catch (error: SecurityException) {
                        publish("failed", error.message ?: "The camera did not start.")
                    }
                },
                ContextCompat.getMainExecutor(context),
            )
        }
    }

    fun stop() {
        listener = null
        main.post {
            isWanted = false
            release()
        }
    }

    fun attach(shown: PreviewView) {
        view = shown
        preview?.surfaceProvider = shown.surfaceProvider
    }

    fun detach(hidden: PreviewView) {
        if (view !== hidden) return
        view = null
        preview?.surfaceProvider = null
    }

    private fun release() {
        provider?.unbindAll()
        camera = null
        preview = null
        capture = null
    }

    private fun bind(owner: LifecycleOwner) {
        val cameras = provider ?: return
        release()
        val wanted =
            if (position == "front") {
                CameraSelector.DEFAULT_FRONT_CAMERA
            } else {
                CameraSelector.DEFAULT_BACK_CAMERA
            }
        val selector =
            if (cameras.hasCamera(wanted)) {
                wanted
            } else {
                cameras.availableCameraInfos.firstOrNull()?.cameraSelector
                    ?: run {
                        publish("failed", "No camera available.")
                        return
                    }
            }
        val shown = Preview.Builder().build().apply { surfaceProvider = view?.surfaceProvider }
        val photos =
            ImageCapture
                .Builder()
                .setCaptureMode(ImageCapture.CAPTURE_MODE_MINIMIZE_LATENCY)
                .setJpegQuality(85)
                .build()
        preview = shown
        capture = photos
        val bound = cameras.bindToLifecycle(owner, selector, shown, photos)
        camera = bound
        bound.cameraInfo.cameraState.observe(owner) { state ->
            if (camera === bound) publishState(state)
        }
    }

    private fun publishState(state: CameraState) {
        when {
            state.type == CameraState.Type.OPEN -> publish("running")
            state.type == CameraState.Type.OPENING -> publish("starting")
            state.error?.type == CameraState.ErrorType.CRITICAL -> publish("failed", "The camera stopped.")
            else -> publish("paused", "paused by the system.")
        }
    }

    private fun publish(
        status: String,
        reason: String = "",
    ) {
        val canFlip =
            provider?.let {
                it.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA) && it.hasCamera(CameraSelector.DEFAULT_FRONT_CAMERA)
            } ?: false
        listener?.invoke(AttachmentCameraState(status, position, canFlip, reason))
    }

    suspend fun captureFile(context: Context): File =
        withContext(Dispatchers.Main) {
            val photos = capture ?: error("The camera is not running.")
            val dir = File(context.cacheDir, "t3-attachment-picker/${UUID.randomUUID()}").apply { mkdirs() }
            val photo = File(dir, "photo-${System.currentTimeMillis()}.jpg")
            suspendCancellableCoroutine { continuation ->
                photos.takePicture(
                    ImageCapture.OutputFileOptions.Builder(photo).build(),
                    ContextCompat.getMainExecutor(context),
                    object : ImageCapture.OnImageSavedCallback {
                        override fun onImageSaved(results: ImageCapture.OutputFileResults) {
                            if (continuation.isActive) continuation.resume(photo)
                        }

                        override fun onError(exception: ImageCaptureException) {
                            if (continuation.isActive) continuation.resumeWithException(exception)
                        }
                    },
                )
            }
        }
}

internal object T3NitroDocumentScanner {
    private const val MIN_RAM_BYTES = 1_700_000_000L
    private val seq = AtomicInteger(0)

    fun isSupported(context: Context): Boolean =
        try {
            val gms = GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(context)
            if (!context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
                false
            } else if (gms != ConnectionResult.SUCCESS) {
                false
            } else {
                val am = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
                if (am != null) {
                    val info = ActivityManager.MemoryInfo()
                    am.getMemoryInfo(info)
                    info.totalMem !in 1 until MIN_RAM_BYTES
                } else {
                    true
                }
            }
        } catch (_: SecurityException) {
            false
        } catch (_: IllegalStateException) {
            false
        }

    suspend fun scanToFile(
        activity: FragmentActivity,
        context: Context,
    ): File? {
        if (!isSupported(context)) error("Document scanning is not supported on this device.")
        val intentSender = requestScanIntent(activity)
        val result = intentSender?.let { launchScanIntent(activity, it) }
        val pdf =
            if (result != null && result.resultCode == Activity.RESULT_OK && result.data != null) {
                GmsDocumentScanningResult.fromActivityResultIntent(result.data)?.pdf
            } else {
                null
            }
        return pdf?.let { saveScannedPdf(context, it) }
    }

    private suspend fun requestScanIntent(activity: FragmentActivity) =
        withContext(Dispatchers.Main) {
            suspendCancellableCoroutine { continuation ->
                val options =
                    GmsDocumentScannerOptions
                        .Builder()
                        .setScannerMode(GmsDocumentScannerOptions.SCANNER_MODE_FULL)
                        .setResultFormats(GmsDocumentScannerOptions.RESULT_FORMAT_PDF)
                        .setGalleryImportAllowed(false)
                        .build()
                GmsDocumentScanning
                    .getClient(options)
                    .getStartScanIntent(activity)
                    .addOnSuccessListener { sender -> if (continuation.isActive) continuation.resume(sender) }
                    .addOnCanceledListener { if (continuation.isActive) continuation.resume(null) }
                    .addOnFailureListener { err -> if (continuation.isActive) continuation.resumeWithException(err) }
            }
        }

    private suspend fun launchScanIntent(
        activity: FragmentActivity,
        intentSender: android.content.IntentSender,
    ) = withContext(Dispatchers.Main) {
        suspendCancellableCoroutine { continuation ->
            val key = "t3_doc_scan_${seq.incrementAndGet()}"
            var launcher: androidx.activity.result.ActivityResultLauncher<IntentSenderRequest>? = null
            launcher =
                activity.activityResultRegistry.register(
                    key,
                    ActivityResultContracts.StartIntentSenderForResult(),
                ) { activityResult ->
                    launcher?.unregister()
                    if (continuation.isActive) continuation.resume(activityResult)
                }
            launcher.launch(IntentSenderRequest.Builder(intentSender).build())
        }
    }

    private suspend fun saveScannedPdf(
        context: Context,
        pdf: GmsDocumentScanningResult.Pdf,
    ): File =
        withContext(Dispatchers.IO) {
            val dir = File(context.cacheDir, "t3-attachment-picker/${UUID.randomUUID()}").apply { mkdirs() }
            val stamp = SimpleDateFormat("yyyy-MM-dd-HHmmss", Locale.US).format(Date())
            val out = File(dir, "Scan-$stamp.pdf")
            context.contentResolver.openInputStream(pdf.uri)?.use { input ->
                out.outputStream().use { output -> input.copyTo(output) }
            } ?: error("The scanned document could not be saved.")
            out
        }
}
