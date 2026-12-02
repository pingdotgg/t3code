package com.margelo.nitro.app.t3uikit

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.os.Handler
import android.os.Looper
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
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
  private var scanner: BarcodeScanner? = null
  private var isActive = false
  private var bound = false
  private var lastScanned: String? = null
  private var lastScannedAtMs = 0L

  init {
    addView(
      previewView,
      LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
    )
  }

  fun setActive(active: Boolean) {
    isActive = active
    if (active) {
      lastScanned = null
      if (isAttachedToWindow) startCamera()
    } else {
      stopCamera()
    }
  }

  override fun onAttachedToWindow() {
    super.onAttachedToWindow()
    if (isActive) startCamera()
  }

  override fun onDetachedFromWindow() {
    stopCamera()
    super.onDetachedFromWindow()
  }

  @SuppressLint("UnsafeOptInUsageError")
  private fun startCamera() {
    if (bound || !isActive || !isAttachedToWindow) return
    if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) !=
      PackageManager.PERMISSION_GRANTED
    ) {
      return
    }
    val activity = runCatching { AndroidHost.activity }.getOrNull() ?: return
    val future = ProcessCameraProvider.getInstance(context)
    future.addListener(
      {
        if (!isActive || !isAttachedToWindow || bound) return@addListener
        val provider = runCatching { future.get() }.getOrNull() ?: return@addListener
        cameraProvider = provider

        val preview = Preview.Builder().build().also {
          it.surfaceProvider = previewView.surfaceProvider
        }
        val options = BarcodeScannerOptions.Builder()
          .setBarcodeFormats(Barcode.FORMAT_QR_CODE)
          .build()
        val barcodeScanner = BarcodeScanning.getClient(options)
        scanner = barcodeScanner

        val analysis = ImageAnalysis.Builder()
          .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
          .build()
        analysis.setAnalyzer(analysisExecutor) { imageProxy ->
          val mediaImage = imageProxy.image
          if (mediaImage == null || !isActive) {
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

        try {
          provider.unbindAll()
          provider.bindToLifecycle(
            activity,
            CameraSelector.DEFAULT_BACK_CAMERA,
            preview,
            analysis,
          )
          bound = true
        } catch (_: Throwable) {
          stopCamera()
        }
      },
      ContextCompat.getMainExecutor(context),
    )
  }

  private fun stopCamera() {
    bound = false
    runCatching { cameraProvider?.unbindAll() }
    runCatching { scanner?.close() }
    scanner = null
  }

  companion object {
    private val analysisExecutor = Executors.newSingleThreadExecutor { r ->
      Thread(r, "t3-qr-analysis").apply { isDaemon = true }
    }
  }
}
