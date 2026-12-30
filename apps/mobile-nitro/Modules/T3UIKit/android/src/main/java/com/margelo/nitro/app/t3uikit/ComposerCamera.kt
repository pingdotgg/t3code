package com.margelo.nitro.app.t3uikit

import android.Manifest
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Outline
import android.graphics.drawable.GradientDrawable
import android.os.Handler
import android.os.Looper
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewOutlineProvider
import android.view.accessibility.AccessibilityNodeInfo
import android.widget.FrameLayout
import android.widget.LinearLayout
import androidx.activity.ComponentDialog
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageCapture
import androidx.camera.core.ImageCaptureException
import androidx.camera.core.Preview
import androidx.camera.core.UseCase
import androidx.camera.core.UseCaseGroup
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.video.FallbackStrategy
import androidx.camera.video.FileOutputOptions
import androidx.camera.video.Quality
import androidx.camera.video.QualitySelector
import androidx.camera.video.Recorder
import androidx.camera.video.Recording
import androidx.camera.video.VideoCapture
import androidx.camera.video.VideoRecordEvent
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import com.margelo.nitro.app.t3platform.OneShotActivityResultLauncher
import com.margelo.nitro.app.t3platform.registerOneShotActivityResult
import java.io.File
import kotlin.math.roundToInt

internal class ComposerCamera(
  private val activity: FragmentActivity,
  private val options: AttachmentPickerOptions,
  private val cancelTitle: String,
  private val photo: File,
  private val video: File,
  private val complete: (Result<File?>) -> Unit,
) : DefaultLifecycleObserver {
  private enum class Phase {
    Opening, Ready, Pressed, RequestingMic, TakingPhoto, StartingVideo, Recording, Discarding,
    Saving, Finished;

    val filming get() = this == StartingVideo || this == Recording
  }

  private enum class Event {
    Streaming, Press, Click, ReleaseOutside, RequestMic, MicAnswered, Record, Started, Discarded, Finish,
  }

  private fun transition(state: Phase, event: Event): Phase = when (event) {
    Event.Streaming -> if (state == Phase.Opening) Phase.Ready else state
    Event.Press -> if (state == Phase.Ready) Phase.Pressed else state
    Event.Click -> when (state) {
      Phase.Ready, Phase.Pressed -> Phase.TakingPhoto
      Phase.StartingVideo -> Phase.Discarding
      Phase.Recording -> Phase.Saving
      else -> state
    }
    Event.ReleaseOutside -> if (state == Phase.Pressed) Phase.Ready else state
    Event.RequestMic -> if (state == Phase.Pressed) Phase.RequestingMic else state
    // The system prompt interrupts the gesture. Wait for another hold after permission is granted.
    Event.MicAnswered -> if (state == Phase.RequestingMic) Phase.Ready else state
    Event.Record -> if (state == Phase.Pressed) Phase.StartingVideo else state
    Event.Started -> if (state == Phase.StartingVideo) Phase.Recording else state
    Event.Discarded -> if (state == Phase.Discarding || state == Phase.Saving) Phase.Ready else state
    Event.Finish -> Phase.Finished
  }

  private var phase = Phase.Opening
  private val handler = Handler(Looper.getMainLooper())
  private val main = ContextCompat.getMainExecutor(activity)
  private val dialog = ComponentDialog(activity, android.R.style.Theme_Translucent_NoTitleBar)
  private val preview = PreviewView(activity).apply {
    implementationMode = PreviewView.ImplementationMode.COMPATIBLE
    scaleType = PreviewView.ScaleType.FILL_CENTER
  }
  private val shutter = object : FrameLayout(activity) {
    override fun onInitializeAccessibilityNodeInfo(info: AccessibilityNodeInfo) {
      super.onInitializeAccessibilityNodeInfo(info)
      if (phase == Phase.Ready) {
        info.addAction(AccessibilityNodeInfo.AccessibilityAction(
          AccessibilityNodeInfo.ACTION_LONG_CLICK, options.startVideoLabel,
        ))
      } else if (phase.filming) {
        info.addAction(AccessibilityNodeInfo.AccessibilityAction(
          AccessibilityNodeInfo.ACTION_CLICK, options.stopVideoLabel,
        ))
      }
    }
  }
  private val disk = GradientDrawable().apply { shape = GradientDrawable.OVAL }
  private val imageCapture = ImageCapture.Builder().build()
  private val videoCapture = VideoCapture.withOutput(
    Recorder.Builder()
      .setQualitySelector(
        QualitySelector.from(Quality.HD, FallbackStrategy.lowerQualityOrHigherThan(Quality.HD)),
      )
      .build(),
  )
  private var recording: Recording? = null
  private var bindSingleCapture: ((UseCase) -> Unit)? = null
  private var permission: OneShotActivityResultLauncher<String>? = null

  fun show() {
    if (!activity.lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED)) return cancel()
    try {
      activity.lifecycle.addObserver(this)
      dialog.setOnCancelListener { cancel() }
      dialog.window?.let { WindowCompat.setDecorFitsSystemWindows(it, false) }
      dialog.setContentView(buildPanel())
      dialog.show()
      dialog.window?.setLayout(MATCH_PARENT, MATCH_PARENT)
      timeout()
      preview.post { bindCamera() }
    } catch (error: Exception) {
      fail(error)
    }
  }

  override fun onStop(owner: LifecycleOwner) = cancel()

  fun cancel() = dispatch(Event.Finish, Result.success(null))

  private fun fail(error: Throwable) = dispatch(Event.Finish, Result.failure(error))

  private fun timeout() {
    handler.postDelayed({ fail(Error("Camera capture timed out.")) }, 15_000)
  }

  private fun dp(value: Int) = (value * activity.resources.displayMetrics.density).roundToInt()

  private fun buildPanel(): View {
    val root = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
    root.addView(View(activity).apply {
      contentDescription = cancelTitle
      setOnClickListener { cancel() }
    }, LinearLayout.LayoutParams(MATCH_PARENT, 0, 0.53f))

    val panel = FrameLayout(activity).apply {
      setBackgroundColor(Color.BLACK)
      outlineProvider = object : ViewOutlineProvider() {
        override fun getOutline(view: View, outline: Outline) {
          val radius = dp(32)
          outline.setRoundRect(0, 0, view.width, view.height + radius, radius.toFloat())
        }
      }
      clipToOutline = true
    }
    root.addView(panel, LinearLayout.LayoutParams(MATCH_PARENT, 0, 0.47f))
    panel.addView(preview, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
    shutter.background = GradientDrawable().apply {
      shape = GradientDrawable.OVAL
      setColor(0x40000000)
      setStroke(dp(4), Color.WHITE)
    }
    shutter.addView(
      View(activity).apply { background = disk },
      FrameLayout.LayoutParams(dp(64), dp(64), Gravity.CENTER),
    )
    val position = FrameLayout.LayoutParams(dp(80), dp(80), Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL)
    position.bottomMargin = dp(32)
    panel.addView(shutter, position)
    ViewCompat.setOnApplyWindowInsetsListener(panel) { _, insets ->
      val bottom = insets.getInsets(WindowInsetsCompat.Type.systemBars()).bottom
      val margin = maxOf(dp(32), bottom + dp(8))
      if (position.bottomMargin != margin) {
        position.bottomMargin = margin
        shutter.requestLayout()
      }
      insets
    }
    shutter.setOnClickListener { dispatch(Event.Click) }
    shutter.setOnLongClickListener {
      dispatch(Event.Press)
      hold()
      true
    }
    val slop = ViewConfiguration.get(activity).scaledTouchSlop
    var shutterPointer = MotionEvent.INVALID_POINTER_ID
    shutter.setOnTouchListener { view, event ->
      if (event.actionMasked == MotionEvent.ACTION_DOWN) {
        shutterPointer = event.getPointerId(0)
        dispatch(Event.Press)
      }
      val index = event.findPointerIndex(shutterPointer)
      when (event.actionMasked) {
        MotionEvent.ACTION_MOVE -> if (index >= 0 && phase == Phase.Pressed) {
          val x = event.getX(index)
          val y = event.getY(index)
          if (x < -slop || x >= view.width + slop || y < -slop || y >= view.height + slop) {
            dispatch(Event.ReleaseOutside)
          }
        }
        MotionEvent.ACTION_POINTER_UP, MotionEvent.ACTION_UP -> if (event.actionIndex == index) {
          shutterPointer = MotionEvent.INVALID_POINTER_ID
          val x = event.getX(index)
          val y = event.getY(index)
          when {
            phase.filming -> view.performClick()
            phase != Phase.Pressed -> Unit
            x >= 0 && x < view.width && y >= 0 && y < view.height -> view.performClick()
            else -> dispatch(Event.ReleaseOutside)
          }
        }
        MotionEvent.ACTION_CANCEL -> {
          shutterPointer = MotionEvent.INVALID_POINTER_ID
          if (phase.filming) cancel() else dispatch(Event.ReleaseOutside)
        }
      }
      true
    }
    render()
    return root
  }

  private fun render() {
    shutter.isLongClickable = phase == Phase.Ready
    shutter.isEnabled = phase.filming || phase == Phase.Ready || phase == Phase.Pressed
    shutter.alpha = if (shutter.isEnabled) 1f else 0.5f
    shutter.contentDescription = if (phase == Phase.Recording) options.recordingLabel else options.shutterLabel
    disk.setColor(if (phase == Phase.Recording) Color.RED else Color.WHITE)
  }

  private fun bindCamera() {
    if (phase != Phase.Opening) return
    val future = try {
      ProcessCameraProvider.getInstance(activity)
    } catch (error: Exception) {
      return fail(error)
    }
    future.addListener({
      if (phase != Phase.Opening) return@addListener
      try {
        val provider = future.get()
        val selector = if (provider.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA)) {
          CameraSelector.DEFAULT_BACK_CAMERA
        } else CameraSelector.DEFAULT_FRONT_CAMERA
        val live = Preview.Builder().build().also { it.surfaceProvider = preview.surfaceProvider }
        fun bind(vararg captures: UseCase) {
          val group = UseCaseGroup.Builder().addUseCase(live)
          captures.forEach { group.addUseCase(it) }
          preview.viewPort?.let { group.setViewPort(it) }
          provider.bindToLifecycle(dialog, selector, group.build())
        }
        try {
          bind(imageCapture, videoCapture)
        } catch (_: IllegalArgumentException) {
          // Some cameras support each capture mode with preview, but not all three streams.
          bindSingleCapture = { capture ->
            provider.unbind(live, imageCapture, videoCapture)
            bind(capture)
          }
          bindSingleCapture?.invoke(imageCapture)
        }
        preview.previewStreamState.observe(dialog) {
          if (it == PreviewView.StreamState.STREAMING) dispatch(Event.Streaming)
        }
      } catch (error: Exception) {
        fail(error)
      }
    }, main)
  }

  private fun dispatch(event: Event, result: Result<File?>? = null) {
    val next = transition(phase, event)
    if (next == phase) return
    phase = next
    handler.removeCallbacksAndMessages(null)
    render()
    try {
      when (next) {
        Phase.Opening, Phase.Recording -> Unit
        Phase.Ready -> if (event == Event.Discarded) {
          recording = null
          video.delete()
          bindSingleCapture?.invoke(imageCapture)
        }
        Phase.Pressed -> handler.postDelayed({ hold() }, 400)
        Phase.RequestingMic -> {
          permission?.cancel()
          var activeLauncher: OneShotActivityResultLauncher<String>? = null
          activeLauncher = registerOneShotActivityResult(
            activity,
            "t3_camera_mic_",
            ActivityResultContracts.RequestPermission(),
          ) { granted ->
            if (permission === activeLauncher) permission = null
            if (granted || activity.shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO)) {
              dispatch(Event.MicAnswered)
            } else {
              fail(Error("Microphone access was denied."))
            }
          }
          if (phase == Phase.RequestingMic) {
            permission = activeLauncher
            activeLauncher.launch(Manifest.permission.RECORD_AUDIO)
          } else {
            activeLauncher.cancel()
          }
        }
        Phase.TakingPhoto -> {
          timeout()
          takePhoto()
        }
        Phase.StartingVideo -> {
          timeout()
          try {
            record()
          } catch (_: SecurityException) {
            fail(Error("Microphone access was denied."))
          }
        }
        Phase.Discarding, Phase.Saving -> {
          timeout()
          recording?.stop()
        }
        Phase.Finished -> {
          activity.lifecycle.removeObserver(this)
          permission?.cancel()
          permission = null
          runCatching { recording?.close() }
          runCatching { dialog.dismiss() }
          complete(checkNotNull(result))
        }
      }
    } catch (error: Exception) {
      fail(error)
    }
  }

  private fun takePhoto() {
    imageCapture.takePicture(
      ImageCapture.OutputFileOptions.Builder(photo).build(),
      main,
      object : ImageCapture.OnImageSavedCallback {
        override fun onError(exception: ImageCaptureException) = fail(exception)
        override fun onImageSaved(output: ImageCapture.OutputFileResults) {
          if (phase == Phase.Finished) photo.delete() else dispatch(Event.Finish, Result.success(photo))
        }
      },
    )
  }

  private fun hold() {
    if (ContextCompat.checkSelfPermission(activity, Manifest.permission.RECORD_AUDIO) ==
      PackageManager.PERMISSION_GRANTED
    ) dispatch(Event.Record) else dispatch(Event.RequestMic)
  }

  private fun record() {
    if (ContextCompat.checkSelfPermission(activity, Manifest.permission.RECORD_AUDIO) !=
      PackageManager.PERMISSION_GRANTED
    ) return fail(Error("Microphone access was denied."))
    shutter.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS)
    bindSingleCapture?.invoke(videoCapture)
    // CameraX reserves 5% of this limit for the MP4 container.
    val output = FileOutputOptions.Builder(video)
      .setFileSizeLimit(options.maxVideoBytes.toLong())
      .build()
    val pending = videoCapture.output.prepareRecording(activity, output)
    recording = pending.withAudioEnabled().start(main) { event ->
      if (phase == Phase.Finished) {
        if (event is VideoRecordEvent.Finalize) video.delete()
      } else if (phase == Phase.Discarding) {
        if (event is VideoRecordEvent.Finalize) dispatch(Event.Discarded)
      } else if (phase == Phase.Saving && event is VideoRecordEvent.Finalize &&
        event.error == VideoRecordEvent.Finalize.ERROR_NO_VALID_DATA
      ) {
        dispatch(Event.Discarded)
      } else if (!event.recordingStats.audioStats.hasAudio()) {
        fail(Error("Could not record audio."))
      } else if (event is VideoRecordEvent.Status && event.recordingStats.recordedDurationNanos > 0) {
        // CameraX sends Start before the first frame reaches the file.
        dispatch(Event.Started)
      } else if (event is VideoRecordEvent.Finalize) {
        val reachedLimit = event.error == VideoRecordEvent.Finalize.ERROR_FILE_SIZE_LIMIT_REACHED
        if ((!event.hasError() || reachedLimit) && video.length() > 0L) {
          dispatch(Event.Finish, Result.success(video))
        } else {
          fail(event.cause ?: Error("Could not record video."))
        }
      }
    }
  }
}
