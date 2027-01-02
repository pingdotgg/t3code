package expo.modules.t3attachmentpicker

import android.app.Activity
import android.content.Context
import android.graphics.BitmapFactory
import android.graphics.Color
import android.media.ExifInterface
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.OrientationEventListener
import android.view.Surface
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.CameraState
import androidx.camera.core.ImageCapture
import androidx.camera.core.ImageCaptureException
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import androidx.lifecycle.LifecycleOwner
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.views.ExpoView
import java.io.File
import java.io.IOException
import java.util.UUID
import java.util.concurrent.ExecutionException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext

internal object T3AttachmentCamera {
  private const val JPEG_QUALITY = 80
  private val main = Handler(Looper.getMainLooper())

  @Volatile
  private var onState: ((Map<String, Any?>) -> Unit)? = null

  private var isWanted = false
  private var position = "back"
  private var provider: ProcessCameraProvider? = null
  private var camera: Camera? = null
  private var preview: Preview? = null
  private var capture: ImageCapture? = null
  private var view: PreviewView? = null
  private var tilt: OrientationEventListener? = null

  fun observe(listener: ((Map<String, Any?>) -> Unit)?) {
    onState = listener
  }

  fun start(context: Context, position: String, activity: () -> Activity?) {
    main.post {
      isWanted = true
      this.position = position
      publish("starting")
      val future = ProcessCameraProvider.getInstance(context)
      future.addListener({
        try {
          provider = future.get()
          if (isWanted) {
            bind(activity() as? LifecycleOwner ?: error("The app is not in front."), context)
          }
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
      }, ContextCompat.getMainExecutor(context))
    }
  }

  fun stop() {
    main.post {
      isWanted = false
      release()
      publish("off")
    }
  }

  private fun release() {
    tilt?.disable()
    tilt = null
    provider?.unbindAll()
    camera = null
    preview = null
    capture = null
  }

  private fun bind(owner: LifecycleOwner, context: Context) {
    val cameras = provider ?: return
    release()
    val wanted = if (position ==
      "front"
    ) {
      CameraSelector.DEFAULT_FRONT_CAMERA
    } else {
      CameraSelector.DEFAULT_BACK_CAMERA
    }
    val selector = if (cameras.hasCamera(
        wanted
      )
    ) {
      wanted
    } else {
      cameras.availableCameraInfos.firstOrNull()?.cameraSelector
        ?: error("No camera available.")
    }
    val shown = Preview.Builder().build().apply { surfaceProvider = view?.surfaceProvider }
    val photos = ImageCapture.Builder()
      .setCaptureMode(ImageCapture.CAPTURE_MODE_MINIMIZE_LATENCY)
      .setJpegQuality(JPEG_QUALITY)
      .build()
    preview = shown
    capture = photos
    val bound = cameras.bindToLifecycle(owner, selector, shown, photos)
    camera = bound
    bound.cameraInfo.cameraState.observe(owner) { state -> if (camera === bound) publish(state) }
    tilt = object : OrientationEventListener(context) {
      override fun onOrientationChanged(degrees: Int) {
        if (degrees == ORIENTATION_UNKNOWN) return
        photos.targetRotation = when (degrees) {
          in 45..134 -> Surface.ROTATION_270
          in 135..224 -> Surface.ROTATION_180
          in 225..314 -> Surface.ROTATION_90
          else -> Surface.ROTATION_0
        }
      }
    }.apply { enable() }
  }

  private fun publish(state: CameraState) {
    val error = state.error
    when {
      state.type == CameraState.Type.OPEN -> publish("running")
      state.type == CameraState.Type.PENDING_OPEN -> publish(
        "paused",
        "another app is using the camera."
      )
      error?.type == CameraState.ErrorType.CRITICAL -> publish("failed", "The camera stopped.")
      state.type == CameraState.Type.OPENING -> publish("starting")
      else -> publish("paused", "paused by the system.")
    }
  }

  private fun publish(status: String, reason: String? = null) {
    onState?.invoke(
      mapOf("status" to status, "position" to position, "canFlip" to canFlip(), "reason" to reason),
    )
  }

  private fun canFlip(): Boolean = provider?.let {
    it.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA) &&
      it.hasCamera(CameraSelector.DEFAULT_FRONT_CAMERA)
  } ?: false

  fun attach(shown: PreviewView) {
    view = shown
    preview?.surfaceProvider = shown.surfaceProvider
  }

  fun detach(hidden: PreviewView) {
    if (view !== hidden) return
    view = null
    preview?.surfaceProvider = null
  }

  suspend fun takePhoto(context: Context): Map<String, Any> {
    val file = withContext(Dispatchers.Main) {
      val photos = capture ?: throw CodedException("The camera is not running.")
      val photo = newAttachmentFile(context, "photo-${System.currentTimeMillis()}.jpg")
      suspendCancellableCoroutine<File> { continuation ->
        photos.takePicture(
          ImageCapture.OutputFileOptions.Builder(photo).build(),
          ContextCompat.getMainExecutor(context),
          object : ImageCapture.OnImageSavedCallback {
            override fun onImageSaved(results: ImageCapture.OutputFileResults) {
              if (continuation.isActive) continuation.resume(photo)
            }

            override fun onError(exception: ImageCaptureException) {
              if (continuation.isActive) {
                continuation.resumeWithException(
                  CodedException("The camera returned no photo.", exception)
                )
              }
            }
          },
        )
      }
    }
    return withContext(Dispatchers.IO) { attachmentImageRecord(file, "image/jpeg") }
  }
}

internal fun newAttachmentFile(context: Context, name: String): File =
  File(context.cacheDir, "t3-attachment-picker/${UUID.randomUUID()}").apply {
    mkdirs()
  }.resolve(name)

internal fun attachmentImageRecord(file: File, type: String): Map<String, Any> {
  val (width, height) = uprightImageSize(file)
  return mapOf(
    "uri" to Uri.fromFile(file).toString(),
    "name" to file.name,
    "type" to type,
    "size" to file.length(),
    "width" to width,
    "height" to height,
  )
}

private fun uprightImageSize(file: File): Pair<Int, Int> = try {
  val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
  BitmapFactory.decodeFile(file.path, bounds)
  val width = bounds.outWidth.coerceAtLeast(0)
  val height = bounds.outHeight.coerceAtLeast(0)
  val turned = when (
    ExifInterface(
      file.path
    ).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
  ) {
    ExifInterface.ORIENTATION_TRANSPOSE,
    ExifInterface.ORIENTATION_ROTATE_90,
    ExifInterface.ORIENTATION_TRANSVERSE,
    ExifInterface.ORIENTATION_ROTATE_270 -> true
    else -> false
  }
  if (turned) height to width else width to height
} catch (_: IOException) {
  0 to 0
} catch (_: IllegalArgumentException) {
  0 to 0
}

internal class T3CameraPreviewView(context: Context, appContext: AppContext) : ExpoView(
  context,
  appContext
) {
  override val shouldUseAndroidLayout = true

  private val preview = PreviewView(context).apply {
    implementationMode = PreviewView.ImplementationMode.COMPATIBLE
    scaleType = PreviewView.ScaleType.FILL_CENTER
    layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
  }

  init {
    setBackgroundColor(Color.BLACK)
    addView(preview)
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    T3AttachmentCamera.attach(preview)
  }

  override fun onDetachedFromWindow() {
    T3AttachmentCamera.detach(preview)
    super.onDetachedFromWindow()
  }
}
