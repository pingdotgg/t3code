package com.margelo.nitro.app.t3uikit

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.util.Size
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.core.UseCase
import androidx.camera.core.UseCaseGroup
import androidx.camera.core.resolutionselector.AspectRatioStrategy
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.findViewTreeLifecycleOwner
import com.google.mlkit.common.sdkinternal.MlKitContext
import com.google.mlkit.vision.barcode.BarcodeScanner
import com.google.mlkit.vision.barcode.BarcodeScannerOptions
import com.google.mlkit.vision.barcode.BarcodeScanning
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.common.InputImage
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitro.renderer.NativeView
import com.margelo.nitro.renderer.ViewOperations
import com.margelo.nitro.renderer.ViewState
import java.util.concurrent.Executors

class HybridQrScannerView
private constructor(
  private val scannerView: QrScannerHostView,
  override val nativeState: ViewState,
) : HybridQrScannerViewSpec(), NativeView, ViewOperations by nativeState {
  override var active: Boolean = false
    set(value) {
      if (field == value) return
      field = value
      scannerView.setActive(value)
    }

  override fun setOnScan(listener: Callback<(data: String) -> Unit>?) {
    scannerView.onScan = listener?.let { cb -> { value -> cb.callAndForget(value) } }
  }

  init {
    nativeState.bind(this)
  }

  companion object : HybridQrScannerViewSpec.Companion {
    override fun constructor(): HybridQrScannerView {
      val host = QrScannerHostView(AndroidHost.context)
      return HybridQrScannerView(host, ViewState(host))
    }
  }
}

private class QrScannerHostView(context: Context) : FrameLayout(context) {
  var onScan: ((String) -> Unit)? = null

  private val mainHandler = Handler(Looper.getMainLooper())
  private val previewView = PreviewView(context).apply {
    implementationMode = PreviewView.ImplementationMode.COMPATIBLE
    scaleType = PreviewView.ScaleType.FILL_CENTER
  }
  private var cameraProvider: ProcessCameraProvider? = null
  private var boundUseCases: Array<UseCase> = emptyArray()
  private var imageAnalysis: ImageAnalysis? = null
  private var scanner: BarcodeScanner? = null
  private var isActive = false
  private var starting = false
  private var bound = false
  private var startGeneration = 0
  private var lastScanned: String? = null
  private var lastScannedAtMs = 0L

  // PreviewView dynamically adds its internal TextureView when SurfaceRequest arrives.
  // Inside a Yoga-positioned NitroViewGroup, force a measure/layout pass on previewView so
  // TextureView receives non-zero bounds and triggers onSurfaceTextureAvailable immediately.
  private val relayoutRunnable = Runnable {
    if (!isAttachedToWindow) return@Runnable
    relayoutPreview()
  }

  init {
    previewView.setOnHierarchyChangeListener(
      object : OnHierarchyChangeListener {
        override fun onChildViewAdded(parent: View?, child: View?) {
          relayoutPreview()
        }

        override fun onChildViewRemoved(parent: View?, child: View?) = Unit
      },
    )
    addView(
      previewView,
      LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
    )
  }

  private fun relayoutPreview() {
    val w = width.takeIf { it > 0 } ?: measuredWidth
    val h = height.takeIf { it > 0 } ?: measuredHeight
    if (w <= 0 || h <= 0) return
    previewView.measure(
      MeasureSpec.makeMeasureSpec(w, MeasureSpec.EXACTLY),
      MeasureSpec.makeMeasureSpec(h, MeasureSpec.EXACTLY),
    )
    previewView.layout(0, 0, w, h)
    previewView.invalidate()
  }

  override fun requestLayout() {
    super.requestLayout()
    removeCallbacks(relayoutRunnable)
    post(relayoutRunnable)
  }

  override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
    super.onLayout(changed, left, top, right, bottom)
    if (right - left > 0 && bottom - top > 0) {
      relayoutPreview()
      if (isActive && !bound && !starting) {
        startCamera()
      }
    }
  }

  fun setActive(active: Boolean) {
    isActive = active
    if (active) {
      lastScanned = null
      if (isAttachedToWindow && width > 0 && height > 0) startCamera()
    } else {
      stopCamera()
    }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    if (isActive && width > 0 && height > 0) {
      relayoutPreview()
      startCamera()
    }
  }

  override fun onDetachedFromWindow() {
    stopCamera()
    super.onDetachedFromWindow()
  }

  @SuppressLint("UnsafeOptInUsageError")
  private fun startCamera() {
    if (bound || starting || !isActive || !isAttachedToWindow || width <= 0 || height <= 0) return
    if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) !=
      PackageManager.PERMISSION_GRANTED
    ) {
      return
    }
    val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return
    val generation = ++startGeneration
    starting = true
    val future = ProcessCameraProvider.getInstance(context)
    future.addListener(
      {
        if (generation != startGeneration || !isActive || !isAttachedToWindow || bound) {
          if (generation == startGeneration) starting = false
          return@addListener
        }
        val lifecycleOwner = findViewTreeLifecycleOwner() ?: activity
        if (lifecycleOwner.lifecycle.currentState == Lifecycle.State.DESTROYED) {
          starting = false
          return@addListener
        }
        val provider = runCatching { future.get() }.getOrNull()
        if (provider == null) {
          starting = false
          return@addListener
        }
        cameraProvider = provider

        val selector = when {
          runCatching { provider.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA) }.getOrDefault(false) ->
            CameraSelector.DEFAULT_BACK_CAMERA
          runCatching { provider.hasCamera(CameraSelector.DEFAULT_FRONT_CAMERA) }.getOrDefault(false) ->
            CameraSelector.DEFAULT_FRONT_CAMERA
          else -> {
            starting = false
            return@addListener
          }
        }

        val preview = Preview.Builder().build().also {
          it.surfaceProvider = previewView.surfaceProvider
        }
        val options = BarcodeScannerOptions.Builder()
          .setBarcodeFormats(Barcode.FORMAT_QR_CODE)
          .build()
        // The manifest removes ML Kit's launch-time init provider, so the first scanner initializes it.
        MlKitContext.initializeIfNeeded(context.applicationContext)
        val barcodeScanner = BarcodeScanning.getClient(options)
        scanner = barcodeScanner

        val analysisResolution = ResolutionSelector.Builder()
          .setAspectRatioStrategy(AspectRatioStrategy.RATIO_4_3_FALLBACK_AUTO_STRATEGY)
          .setResolutionStrategy(
            ResolutionStrategy(
              Size(1280, 720),
              ResolutionStrategy.FALLBACK_RULE_CLOSEST_LOWER_THEN_HIGHER,
            ),
          )
          .build()
        val analysis = ImageAnalysis.Builder()
          .setResolutionSelector(analysisResolution)
          .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
          .build()
        imageAnalysis = analysis
        analysis.setAnalyzer(analysisExecutor) { imageProxy ->
          val mediaImage = imageProxy.image
          if (mediaImage == null || !isActive || generation != startGeneration) {
            imageProxy.close()
            return@setAnalyzer
          }
          val input = InputImage.fromMediaImage(mediaImage, imageProxy.imageInfo.rotationDegrees)
          barcodeScanner.process(input)
            .addOnSuccessListener { barcodes ->
              val raw = barcodes.firstNotNullOfOrNull { it.rawValue?.takeIf(String::isNotEmpty) }
              if (raw != null) {
                val now = System.currentTimeMillis()
                if (raw != lastScanned || now - lastScannedAtMs > 1_500L) {
                  lastScanned = raw
                  lastScannedAtMs = now
                  mainHandler.post { onScan?.invoke(raw) }
                }
              }
            }
            .addOnCompleteListener { imageProxy.close() }
        }

        val groupBuilder = UseCaseGroup.Builder()
          .addUseCase(preview)
          .addUseCase(analysis)
        previewView.viewPort?.let { groupBuilder.setViewPort(it) }

        try {
          provider.unbindAll()
          provider.bindToLifecycle(lifecycleOwner, selector, groupBuilder.build())
          boundUseCases = arrayOf(preview, analysis)
          bound = true
          starting = false
          relayoutPreview()
          post(relayoutRunnable)
        } catch (t: Throwable) {
          Log.e("T3QrScanner", "Failed to bind camera (owner=${lifecycleOwner.lifecycle.currentState})", t)
          stopCamera()
        }
      },
      ContextCompat.getMainExecutor(context),
    )
  }

  private fun stopCamera() {
    startGeneration++
    starting = false
    bound = false
    removeCallbacks(relayoutRunnable)
    runCatching { imageAnalysis?.clearAnalyzer() }
    imageAnalysis = null
    val useCases = boundUseCases
    boundUseCases = emptyArray()
    if (useCases.isNotEmpty()) {
      runCatching { cameraProvider?.unbind(*useCases) }
    } else {
      runCatching { cameraProvider?.unbindAll() }
    }
    val toClose = scanner
    scanner = null
    if (toClose != null) {
      analysisExecutor.execute { runCatching { toClose.close() } }
    }
  }

  companion object {
    private val analysisExecutor = Executors.newSingleThreadExecutor { r ->
      Thread(r, "t3-qr-analysis").apply { isDaemon = true }
    }
  }
}
