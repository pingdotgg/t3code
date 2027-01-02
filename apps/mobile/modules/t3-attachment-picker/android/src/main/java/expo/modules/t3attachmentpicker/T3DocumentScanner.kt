package expo.modules.t3attachmentpicker

import android.app.Activity
import android.app.ActivityManager
import android.content.Context
import android.content.IntentSender
import android.content.pm.PackageManager
import android.net.Uri
import androidx.core.app.ActivityCompat
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailability
import com.google.mlkit.vision.documentscanner.GmsDocumentScannerOptions
import com.google.mlkit.vision.documentscanner.GmsDocumentScanning
import com.google.mlkit.vision.documentscanner.GmsDocumentScanningResult
import expo.modules.kotlin.events.OnActivityResultPayload
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.records.Field
import expo.modules.kotlin.records.Record
import java.io.File
import java.io.IOException
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.CancellableContinuation
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext

class T3ScanDocumentOptions : Record {
  @Field var maxPages: Int? = null

  @Field var allowGalleryImport: Boolean? = null

  @Field var maxDimension: Double? = null

  @Field var compressionQuality: Double? = null
}

internal object T3AttachmentDocumentScanner {
  private const val SCAN_DOCUMENT_REQUEST_CODE = 42317
  private const val MIN_RAM_BYTES = 1_700_000_000L
  private const val STALE_FILE_LIFETIME_MS = 24L * 60L * 60L * 1000L

  private val lock = Any()
  private var pendingScan: CancellableContinuation<OnActivityResultPayload>? = null

  fun isSupported(context: Context): Boolean = try {
    if (!context.packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
      false
    } else if (GoogleApiAvailability.getInstance().isGooglePlayServicesAvailable(context) !=
      ConnectionResult.SUCCESS
    ) {
      false
    } else {
      val activityManager = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
      if (activityManager != null) {
        val memInfo = ActivityManager.MemoryInfo()
        activityManager.getMemoryInfo(memInfo)
        memInfo.totalMem !in 1 until MIN_RAM_BYTES
      } else {
        true
      }
    }
  } catch (_: SecurityException) {
    false
  } catch (_: IllegalStateException) {
    false
  }

  suspend fun scan(
    activity: Activity,
    context: Context,
    options: T3ScanDocumentOptions?
  ): Map<String, Any?> {
    if (!isSupported(context)) {
      throw CodedException("Document scanning is not supported on this device.")
    }

    val intentSender = withContext(Dispatchers.Main) { requestScanIntent(activity, options) }
    val payload = intentSender?.let { launchAndAwaitResult(activity, it) }
    val pdf =
      if (payload != null && payload.resultCode == Activity.RESULT_OK && payload.data != null) {
        GmsDocumentScanningResult.fromActivityResultIntent(payload.data)?.pdf
      } else {
        null
      }

    return if (pdf == null) {
      mapOf("canceled" to true)
    } else {
      saveScannedPdf(context, pdf)
    }
  }

  private suspend fun saveScannedPdf(
    context: Context,
    pdf: GmsDocumentScanningResult.Pdf
  ): Map<String, Any?> = withContext(Dispatchers.IO) {
    pruneStaleCacheDirectories(context)
    val file = newAttachmentFile(
      context,
      "Scan-${SimpleDateFormat("yyyy-MM-dd-HHmmss", Locale.US).format(Date())}.pdf",
    )
    val copied = context.contentResolver.openInputStream(pdf.uri)?.use { input ->
      file.outputStream().use { output -> input.copyTo(output) }
      true
    } ?: false
    if (!copied || !file.exists() || file.length() <= 0L) {
      file.delete()
      throw CodedException("The scanned document could not be saved.")
    }
    mapOf(
      "canceled" to false,
      "uri" to Uri.fromFile(file).toString(),
      "fileName" to file.name,
      "mimeType" to "application/pdf",
      "size" to file.length(),
      "pageCount" to pdf.pageCount,
    )
  }

  fun onActivityResult(payload: OnActivityResultPayload) {
    if (payload.requestCode != SCAN_DOCUMENT_REQUEST_CODE) return
    val continuation = synchronized(lock) {
      val current = pendingScan
      pendingScan = null
      current
    }
    if (continuation != null && continuation.isActive) {
      continuation.resume(payload)
    }
  }

  fun cancelPending() {
    val continuation = synchronized(lock) {
      val current = pendingScan
      pendingScan = null
      current
    }
    if (continuation != null && continuation.isActive) {
      continuation.resume(
        OnActivityResultPayload(SCAN_DOCUMENT_REQUEST_CODE, Activity.RESULT_CANCELED, null),
      )
    }
  }

  private suspend fun requestScanIntent(
    activity: Activity,
    options: T3ScanDocumentOptions?
  ): IntentSender? = suspendCancellableCoroutine { continuation ->
    val builder = GmsDocumentScannerOptions.Builder()
      .setScannerMode(GmsDocumentScannerOptions.SCANNER_MODE_FULL)
      .setResultFormats(GmsDocumentScannerOptions.RESULT_FORMAT_PDF)
      .setGalleryImportAllowed(options?.allowGalleryImport ?: false)
    val maxPages = options?.maxPages
    if (maxPages != null && maxPages >= 1) {
      builder.setPageLimit(maxPages)
    }
    GmsDocumentScanning.getClient(builder.build())
      .getStartScanIntent(activity)
      .addOnSuccessListener { intentSender ->
        if (continuation.isActive) continuation.resume(intentSender)
      }
      .addOnCanceledListener {
        if (continuation.isActive) continuation.resume(null)
      }
      .addOnFailureListener { exception ->
        if (continuation.isActive) {
          continuation.resumeWithException(
            CodedException("Document scanner could not be started.", exception),
          )
        }
      }
  }

  private suspend fun launchAndAwaitResult(
    activity: Activity,
    intentSender: IntentSender
  ): OnActivityResultPayload = withContext(Dispatchers.Main) {
    suspendCancellableCoroutine { continuation ->
      val acquired = synchronized(lock) {
        if (pendingScan != null) {
          false
        } else {
          pendingScan = continuation
          true
        }
      }
      if (!acquired) {
        continuation.resumeWithException(CodedException("A document scan is already in progress."))
        return@suspendCancellableCoroutine
      }
      continuation.invokeOnCancellation {
        synchronized(lock) {
          if (pendingScan === continuation) {
            pendingScan = null
          }
        }
      }
      try {
        ActivityCompat.startIntentSenderForResult(
          activity,
          intentSender,
          SCAN_DOCUMENT_REQUEST_CODE,
          null,
          0,
          0,
          0,
          null,
        )
      } catch (exception: IntentSender.SendIntentException) {
        synchronized(lock) {
          if (pendingScan === continuation) {
            pendingScan = null
          }
        }
        if (continuation.isActive) {
          continuation.resumeWithException(
            CodedException("Document scanner could not be opened.", exception),
          )
        }
      } catch (exception: SecurityException) {
        synchronized(lock) {
          if (pendingScan === continuation) {
            pendingScan = null
          }
        }
        if (continuation.isActive) {
          continuation.resumeWithException(
            CodedException("Document scanner could not be opened.", exception),
          )
        }
      }
    }
  }

  private fun pruneStaleCacheDirectories(context: Context) {
    try {
      val root = File(context.cacheDir, "t3-attachment-picker")
      val entries = root.listFiles() ?: return
      val cutoff = System.currentTimeMillis() - STALE_FILE_LIFETIME_MS
      for (entry in entries) {
        if (entry.lastModified() < cutoff) {
          entry.deleteRecursively()
        }
      }
    } catch (_: SecurityException) {
      // Best-effort cleanup only.
    } catch (_: IOException) {
      // Best-effort cleanup only.
    }
  }
}
