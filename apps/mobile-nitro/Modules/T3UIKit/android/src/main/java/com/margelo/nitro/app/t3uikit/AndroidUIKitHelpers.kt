package com.margelo.nitro.app.t3uikit

import android.app.Dialog
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.RectF
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import android.util.TypedValue
import android.view.FrameMetrics
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.Window
import android.webkit.MimeTypeMap
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.MediaController
import android.widget.TextView
import android.widget.VideoView
import androidx.core.app.FrameMetricsAggregator
import androidx.core.content.FileProvider
import androidx.exifinterface.media.ExifInterface
import androidx.fragment.app.FragmentActivity
import com.caverock.androidsvg.SVG
import com.google.android.material.button.MaterialButton
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.util.Locale
import java.util.UUID
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt
import kotlin.math.sqrt

internal object AttachmentImporter {
  private const val ATTACHMENTS_REL_DIR = "composer-attachments"
  private const val THUMB_EDGE_PX = 256
  private val HEIC_MIME_TYPES = setOf("image/heic", "image/heif")
  // Keep in sync with GENERIC_MIME_TYPES in packages/shared/src/image.ts.
  private val GENERIC_MIME_TYPES = setOf(
    "application/octet-stream",
    "binary/octet-stream",
    "application/unknown",
    "video/mp2t",
    "video/vnd.dlna.mpeg-tts",
  )

  fun importUris(
    context: Context,
    uris: List<Uri>,
    options: AttachmentPickerOptions,
    treatImagesOnlyAsImage: Boolean,
  ): AttachmentPickResult {
    val attachments = ArrayList<PickedAttachment>()
    val failed = ArrayList<String>()
    val limit = options.selectionLimit.toInt().takeIf { it > 0 } ?: Int.MAX_VALUE
    val allowedImageMimes = options.imageMimeTypes.map { it.lowercase(Locale.ROOT) }.toSet()

    for (uri in uris.take(limit)) {
      val displayName = resolveDisplayName(context, uri)
      try {
        val picked = importOne(context, uri, displayName, options, allowedImageMimes, treatImagesOnlyAsImage)
        if (picked != null) attachments.add(picked) else failed.add(displayName)
      } catch (_: Throwable) {
        failed.add(displayName)
      }
    }
    return AttachmentPickResult(attachments.toTypedArray(), failed.toTypedArray())
  }

  private fun importOne(
    context: Context,
    uri: Uri,
    displayName: String,
    options: AttachmentPickerOptions,
    allowedImageMimes: Set<String>,
    treatImagesOnlyAsImage: Boolean,
  ): PickedAttachment? {
    val mime = resolveMimeType(context, uri, displayName)
    val cacheRoot = File(context.cacheDir, "t3code").apply { mkdirs() }
    val outDir = File(cacheRoot, ATTACHMENTS_REL_DIR).apply { mkdirs() }

    val isImage = mime.startsWith("image/")
    val isVideo = mime.startsWith("video/")

    if (isImage) {
      // Bounds, orientation and pixels are read from a cache copy, so a large photo is never
      // held in memory whole and its provider is read once.
      val source = File(outDir, "${UUID.randomUUID()}.import")
      try {
        // Only a document can be too large: any other image is shrunk to fit.
        val copyLimit =
          if (treatImagesOnlyAsImage) 0L
          else max(options.maxImageBytes.toLong() * 8, options.maxVideoBytes.toLong())
        val sourceBytes = copyUriToFile(context, uri, source, copyLimit)
        if (sourceBytes <= 0L) return null
        if (copyLimit > 0L && sourceBytes > copyLimit) {
          val ext = extensionFor(displayName, mime, "bin")
          return PickedAttachment(
            path = "$ATTACHMENTS_REL_DIR/${UUID.randomUUID()}.$ext",
            name = displayName,
            mimeType = mime,
            sizeBytes = sourceBytes.toDouble(),
            kind = "file",
            width = 0.0,
            height = 0.0,
            thumbnailPath = "",
          )
        }
        if (!treatImagesOnlyAsImage && options.maxImageBytes > 0 && sourceBytes > options.maxImageBytes.toLong() * 8) {
          return savePlainFile(source, outDir, displayName, mime)
        }
        return saveFittedImage(source, outDir, displayName, mime, options, allowedImageMimes)
      } finally {
        // A kept original was renamed away; anything else leaves the copy to remove.
        source.delete()
      }
    }

    if (isVideo) {
      val ext = extensionFor(displayName, mime, "mp4")
      val fileName = "${UUID.randomUUID()}.$ext"
      val dest = File(outDir, fileName)
      var attachment: PickedAttachment? = null
      try {
        val maxBytes = options.maxVideoBytes.toLong()
        val copiedBytes = copyUriToFile(context, uri, dest, maxBytes)
        if (copiedBytes <= 0L) return null
        val (w, h, thumbRel) =
          if (maxBytes > 0L && copiedBytes > maxBytes) Triple(0, 0, "")
          else extractVideoMetadata(dest, outDir)
        attachment = PickedAttachment(
          path = "$ATTACHMENTS_REL_DIR/$fileName",
          name = displayName,
          mimeType = mime,
          sizeBytes = copiedBytes.toDouble(),
          kind = "video",
          width = w.toDouble(),
          height = h.toDouble(),
          thumbnailPath = thumbRel,
        )
        return attachment
      } finally {
        if (attachment == null) dest.delete()
      }
    }

    val ext = extensionFor(displayName, mime, "bin")
    val fileName = "${UUID.randomUUID()}.$ext"
    val dest = File(outDir, fileName)
    val copiedBytes = copyUriToFile(context, uri, dest, options.maxVideoBytes.toLong())
    if (copiedBytes <= 0L) {
      dest.delete()
      return null
    }
    return PickedAttachment(
      path = "$ATTACHMENTS_REL_DIR/$fileName",
      name = displayName,
      mimeType = mime,
      sizeBytes = copiedBytes.toDouble(),
      kind = "file",
      width = 0.0,
      height = 0.0,
      thumbnailPath = "",
    )
  }

  private fun savePlainFile(
    source: File,
    outDir: File,
    displayName: String,
    mime: String,
  ): PickedAttachment {
    val ext = extensionFor(displayName, mime, "bin")
    val fileName = "${UUID.randomUUID()}.$ext"
    val dest = File(outDir, fileName)
    moveFile(source, dest)
    return PickedAttachment(
      path = "$ATTACHMENTS_REL_DIR/$fileName",
      name = displayName,
      mimeType = mime,
      sizeBytes = dest.length().toDouble(),
      kind = "file",
      width = 0.0,
      height = 0.0,
      thumbnailPath = "",
    )
  }

  private fun saveFittedImage(
    source: File,
    outDir: File,
    displayName: String,
    mime: String,
    options: AttachmentPickerOptions,
    allowedImageMimes: Set<String>,
  ): PickedAttachment? {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(source.path, bounds)
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) {
      return savePlainFile(source, outDir, displayName, mime)
    }
    val maxEdge = options.maxImageEdge.toInt().takeIf { it > 0 } ?: 2048
    val maxBytes = options.maxImageBytes.toLong().takeIf { it > 0 } ?: (5L * 1024 * 1024)

    val orientation = runCatching {
      source.inputStream().use { input ->
        ExifInterface(input).getAttributeInt(
          ExifInterface.TAG_ORIENTATION,
          ExifInterface.ORIENTATION_NORMAL,
        )
      }
    }.getOrDefault(ExifInterface.ORIENTATION_NORMAL)
    val needsRotation = orientation != ExifInterface.ORIENTATION_NORMAL &&
      orientation != ExifInterface.ORIENTATION_UNDEFINED

    val sourceBytes = source.length()
    val longest = max(bounds.outWidth, bounds.outHeight)
    val canKeepOriginal = !needsRotation &&
      longest <= maxEdge &&
      sourceBytes <= maxBytes &&
      (allowedImageMimes.isEmpty() || mime.lowercase(Locale.ROOT) in allowedImageMimes)

    if (canKeepOriginal) {
      val ext = extensionFor(displayName, mime, "jpg")
      val fileName = "${UUID.randomUUID()}.$ext"
      val dest = File(outDir, fileName)
      moveFile(source, dest)
      val decoded = decodeSampledBitmap(dest, THUMB_EDGE_PX)
      val thumbRel = decoded?.let { bmp ->
        val rel = writeThumbnail(bmp, outDir)
        bmp.recycle()
        rel
      }.orEmpty()
      return PickedAttachment(
        path = "$ATTACHMENTS_REL_DIR/$fileName",
        name = displayName,
        mimeType = mime,
        sizeBytes = sourceBytes.toDouble(),
        kind = "image",
        width = bounds.outWidth.toDouble(),
        height = bounds.outHeight.toDouble(),
        thumbnailPath = thumbRel,
      )
    }

    var bitmap = decodeSampledBitmap(source, maxEdge) ?: return null
    if (needsRotation) {
      val rotated = applyExifRotation(bitmap, orientation)
      if (rotated !== bitmap) bitmap.recycle()
      bitmap = rotated
    }
    if (max(bitmap.width, bitmap.height) > maxEdge) {
      val scale = maxEdge.toFloat() / max(bitmap.width, bitmap.height).toFloat()
      val scaled = Bitmap.createScaledBitmap(
        bitmap,
        max(1, (bitmap.width * scale).roundToInt()),
        max(1, (bitmap.height * scale).roundToInt()),
        true,
      )
      if (scaled !== bitmap) bitmap.recycle()
      bitmap = scaled
    }

    val outStream = ByteArrayOutputStream()
    var encoded = encodeJpegWithinBytes(bitmap, maxBytes, outStream)
    var shrinks = 0
    while (encoded.size > maxBytes && shrinks < 3) {
      val scale = sqrt(maxBytes.toDouble() / encoded.size.toDouble()) * 0.9
      val nextW = max(1, (bitmap.width * scale).toInt())
      val nextH = max(1, (bitmap.height * scale).toInt())
      if (nextW >= bitmap.width && nextH >= bitmap.height) break
      val scaled = Bitmap.createScaledBitmap(bitmap, nextW, nextH, true)
      if (scaled !== bitmap) bitmap.recycle()
      bitmap = scaled
      encoded = encodeJpegWithinBytes(bitmap, maxBytes, outStream)
      shrinks += 1
    }
    if (encoded.size > maxBytes) {
      bitmap.recycle()
      return null
    }

    val fileName = "${UUID.randomUUID()}.jpg"
    val dest = File(outDir, fileName)
    dest.writeBytes(encoded)
    val thumbRel = writeThumbnail(bitmap, outDir)
    val finalW = bitmap.width
    val finalH = bitmap.height
    bitmap.recycle()

    val jpegName = if (displayName.endsWith(".jpg", true) || displayName.endsWith(".jpeg", true)) {
      displayName
    } else {
      "${displayName.substringBeforeLast('.')}.jpg"
    }
    return PickedAttachment(
      path = "$ATTACHMENTS_REL_DIR/$fileName",
      name = jpegName,
      mimeType = "image/jpeg",
      sizeBytes = encoded.size.toDouble(),
      kind = "image",
      width = finalW.toDouble(),
      height = finalH.toDouble(),
      thumbnailPath = thumbRel,
    )
  }

  private fun encodeJpegWithinBytes(
    bitmap: Bitmap,
    maxBytes: Long,
    outStream: ByteArrayOutputStream,
  ): ByteArray {
    var quality = 88
    while (true) {
      outStream.reset()
      bitmap.compress(Bitmap.CompressFormat.JPEG, quality, outStream)
      val encoded = outStream.toByteArray()
      if (encoded.size <= maxBytes || quality <= 35) return encoded
      quality -= 12
    }
  }

  private fun writeThumbnail(bitmap: Bitmap, outDir: File): String {
    val longest = max(bitmap.width, bitmap.height)
    val thumb = if (longest > THUMB_EDGE_PX) {
      val scale = THUMB_EDGE_PX.toFloat() / longest.toFloat()
      Bitmap.createScaledBitmap(
        bitmap,
        max(1, (bitmap.width * scale).roundToInt()),
        max(1, (bitmap.height * scale).roundToInt()),
        true,
      )
    } else {
      bitmap
    }
    val thumbName = "thumb-${UUID.randomUUID()}.jpg"
    val dest = File(outDir, thumbName)
    val written = try {
      FileOutputStream(dest).use { out -> thumb.compress(Bitmap.CompressFormat.JPEG, 78, out) }
    } catch (_: Exception) {
      false
    } finally {
      if (thumb !== bitmap) thumb.recycle()
    }
    if (!written) {
      dest.delete()
      return ""
    }
    return "$ATTACHMENTS_REL_DIR/$thumbName"
  }

  private fun extractVideoMetadata(file: File, outDir: File): Triple<Int, Int, String> {
    val retriever = MediaMetadataRetriever()
    return try {
      retriever.setDataSource(file.absolutePath)
      val w = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_WIDTH)?.toIntOrNull() ?: 0
      val h = retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_VIDEO_HEIGHT)?.toIntOrNull() ?: 0
      val frame = retriever.getFrameAtTime(0)
      val thumbRel = frame?.let { bmp ->
        val rel = writeThumbnail(bmp, outDir)
        bmp.recycle()
        rel
      }.orEmpty()
      Triple(w, h, thumbRel)
    } catch (_: Throwable) {
      Triple(0, 0, "")
    } finally {
      runCatching { retriever.release() }
    }
  }

  private fun decodeSampledBitmap(file: File, targetEdge: Int): Bitmap? {
    val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(file.path, opts)
    var sample = 1
    val longest = max(opts.outWidth, opts.outHeight)
    while (longest / (sample * 2) >= targetEdge) sample *= 2
    val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sample }
    return BitmapFactory.decodeFile(file.path, decodeOpts)
  }

  private fun applyExifRotation(bitmap: Bitmap, orientation: Int): Bitmap {
    val matrix = Matrix()
    when (orientation) {
      ExifInterface.ORIENTATION_ROTATE_90 -> matrix.postRotate(90f)
      ExifInterface.ORIENTATION_ROTATE_180 -> matrix.postRotate(180f)
      ExifInterface.ORIENTATION_ROTATE_270 -> matrix.postRotate(270f)
      ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> matrix.postScale(-1f, 1f)
      ExifInterface.ORIENTATION_FLIP_VERTICAL -> matrix.postScale(1f, -1f)
      else -> return bitmap
    }
    return Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, matrix, true)
  }

  private fun moveFile(source: File, dest: File) {
    if (!source.renameTo(dest)) throw IllegalStateException("Could not move ${source.name}")
  }

  /**
   * Copies [uri] into [dest] up to a positive [maxBytes]. Local files already over [maxBytes] are
   * measured without copying; streams stop one byte past [maxBytes] and discard the partial file so
   * JS can reject by `sizeBytes` without keeping oversized data in cache.
   */
  private fun copyUriToFile(context: Context, uri: Uri, dest: File, maxBytes: Long): Long {
    val bounded = maxBytes in 1 until Long.MAX_VALUE
    try {
      if (uri.scheme == "file" || uri.scheme == null) {
        val src = File(uri.path ?: throw IllegalArgumentException("Missing file path"))
        src.inputStream().use { input ->
          if (maxBytes > 0L) {
            val knownSize = runCatching { input.channel.size() }.getOrDefault(0L)
            if (knownSize > maxBytes) return knownSize
          }
          dest.outputStream().use { output ->
            if (bounded) copyAtMost(input, output, maxBytes + 1) else input.copyTo(output)
          }
        }
      } else {
        context.contentResolver.openInputStream(uri)?.use { input ->
          dest.outputStream().use { output ->
            if (bounded) copyAtMost(input, output, maxBytes + 1) else input.copyTo(output)
          }
        } ?: throw IllegalStateException("Could not open URI")
      }
      val copiedBytes = dest.length()
      if (maxBytes > 0L && copiedBytes > maxBytes) {
        dest.delete()
      }
      return copiedBytes
    } catch (error: Throwable) {
      dest.delete()
      throw error
    }
  }

  private fun copyAtMost(input: InputStream, output: OutputStream, maxBytes: Long) {
    val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
    var remaining = maxBytes
    while (remaining > 0) {
      val read = input.read(buffer, 0, minOf(buffer.size.toLong(), remaining).toInt())
      if (read < 0) return
      output.write(buffer, 0, read)
      remaining -= read
    }
  }

  private fun resolveDisplayName(context: Context, uri: Uri): String {
    if (uri.scheme == "content") {
      runCatching {
        context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
          ?.use { cursor ->
            if (cursor.moveToFirst()) {
              val name = cursor.getString(0)
              if (!name.isNullOrBlank()) return name
            }
          }
      }
    }
    return uri.lastPathSegment?.substringAfterLast('/')?.takeIf { it.isNotBlank() } ?: "attachment"
  }

  private fun resolveMimeType(context: Context, uri: Uri, displayName: String): String {
    val reported =
      if (uri.scheme == "content") context.contentResolver.getType(uri)?.takeIf { it.isNotBlank() } else null
    val isGeneric = reported?.substringBefore(';')?.trim()?.lowercase(Locale.ROOT) in GENERIC_MIME_TYPES
    if (reported != null && !isGeneric) return reported
    val ext = displayName.substringAfterLast('.', "").lowercase(Locale.ROOT)
    val inferred = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)
    if (reported == null) return inferred ?: "application/octet-stream"
    // Only HEIC needs conversion: resizing another picture could drop its animation or original bytes.
    return inferred?.takeIf { it in HEIC_MIME_TYPES } ?: reported
  }

  private fun extensionFor(displayName: String, mime: String, fallback: String): String {
    val fromName = displayName.substringAfterLast('.', "").lowercase(Locale.ROOT)
    if (fromName.isNotEmpty() && fromName.length <= 6 && fromName.all { it.isLetterOrDigit() }) {
      return fromName
    }
    return MimeTypeMap.getSingleton().getExtensionFromMimeType(mime) ?: fallback
  }
}

internal object SvgRasterizer {
  fun rasterizeToPng(svgSource: String, pixelSize: Int): ByteArray {
    val target = pixelSize.coerceIn(16, 2048)
    val svg = SVG.getFromString(svgSource)
    val docW = svg.documentWidth.takeIf { it > 0f }
      ?: svg.documentViewBox?.width()?.takeIf { it > 0f }
      ?: target.toFloat()
    val docH = svg.documentHeight.takeIf { it > 0f }
      ?: svg.documentViewBox?.height()?.takeIf { it > 0f }
      ?: target.toFloat()
    val scale = target.toFloat() / max(docW, docH)
    val outW = max(1, (docW * scale).roundToInt())
    val outH = max(1, (docH * scale).roundToInt())
    svg.setDocumentWidth(outW.toFloat())
    svg.setDocumentHeight(outH.toFloat())
    val bitmap = Bitmap.createBitmap(outW, outH, Bitmap.Config.ARGB_8888)
    try {
      val canvas = Canvas(bitmap)
      svg.renderToCanvas(canvas, RectF(0f, 0f, outW.toFloat(), outH.toFloat()))
      val out = ByteArrayOutputStream()
      bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
      return out.toByteArray()
    } finally {
      bitmap.recycle()
    }
  }
}

internal object CacheFilePreviewer {
  fun show(activity: FragmentActivity, paths: Array<String>, names: Array<String>, startIndex: Int) {
    if (paths.isEmpty()) return
    val base = File(activity.cacheDir, "t3code")
    // T3Platform's keepCacheFiles copies saved attachments to filesDir.
    val files = paths.map { rel ->
      val path = rel.trimStart('/')
      File(activity.filesDir, path).takeIf { path.startsWith("composer-attachments/") && it.isFile }
        ?: File(base, path)
    }
    var currentIndex = startIndex.coerceIn(0, files.lastIndex)
    val initialFile = files[currentIndex]
    val initialExt = initialFile.extension.lowercase(Locale.ROOT)
    val playable = setOf("mp4", "mov", "webm", "mkv", "wav", "wave")
    val isMedia = initialExt in playable || initialExt in setOf("jpg", "jpeg", "png", "webp", "gif", "bmp")

    if (!isMedia) {
      openExternally(activity, initialFile)
      return
    }

    val dialog = Dialog(activity, android.R.style.Theme_Black_NoTitleBar_Fullscreen)
    val density = activity.resources.displayMetrics.density
    val dp = { v: Int -> (v * density).toInt() }

    val root = LinearLayout(activity).apply {
      orientation = LinearLayout.VERTICAL
      setBackgroundColor(Color.BLACK)
    }

    val topBar = LinearLayout(activity).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER_VERTICAL
      setPadding(dp(12), dp(36), dp(12), dp(8))
      setBackgroundColor(0xCC111111.toInt())
    }
    val titleView = TextView(activity).apply {
      setTextColor(Color.WHITE)
      setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
      maxLines = 1
    }
    val shareBtn = MaterialButton(activity).apply { text = "Share" }
    val closeBtn = MaterialButton(activity).apply {
      text = "Close"
      setOnClickListener { dialog.dismiss() }
    }
    topBar.addView(titleView, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))
    topBar.addView(shareBtn)
    topBar.addView(closeBtn)
    root.addView(topBar)

    val stage = FrameLayout(activity)
    root.addView(stage, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))

    val navBar = LinearLayout(activity).apply {
      orientation = LinearLayout.HORIZONTAL
      gravity = Gravity.CENTER
      setPadding(dp(12), dp(8), dp(12), dp(24))
      visibility = if (files.size > 1) View.VISIBLE else View.GONE
    }
    val prevBtn = MaterialButton(activity).apply { text = "Previous" }
    val counterView = TextView(activity).apply {
      setTextColor(Color.WHITE)
      setPadding(dp(16), 0, dp(16), 0)
    }
    val nextBtn = MaterialButton(activity).apply { text = "Next" }
    navBar.addView(prevBtn)
    navBar.addView(counterView)
    navBar.addView(nextBtn)
    root.addView(navBar)

    fun renderCurrent() {
      stage.removeAllViews()
      val file = files[currentIndex]
      val label = names.getOrNull(currentIndex)?.ifEmpty { file.name } ?: file.name
      titleView.text = label
      counterView.text = "${currentIndex + 1} / ${files.size}"
      prevBtn.isEnabled = currentIndex > 0
      nextBtn.isEnabled = currentIndex < files.lastIndex
      shareBtn.setOnClickListener { shareExistingFile(activity, file) }

      val ext = file.extension.lowercase(Locale.ROOT)
      if (ext in playable) {
        val video = VideoView(activity).apply {
          setVideoURI(Uri.fromFile(file))
          val controller = MediaController(activity)
          controller.setAnchorView(this)
          setMediaController(controller)
          setOnPreparedListener {
            it.isLooping = false
            start()
            if (ext == "wav" || ext == "wave") controller.show(0)
          }
        }
        stage.addView(
          video,
          FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT,
            Gravity.CENTER,
          ),
        )
      } else {
        val imageView = ImageView(activity).apply {
          scaleType = ImageView.ScaleType.FIT_CENTER
          val bmp = runCatching { BitmapFactory.decodeFile(file.absolutePath) }.getOrNull()
          setImageBitmap(bmp)
        }
        stage.addView(
          imageView,
          FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT,
            ViewGroup.LayoutParams.MATCH_PARENT,
          ),
        )
      }
    }

    prevBtn.setOnClickListener {
      if (currentIndex > 0) {
        currentIndex--
        renderCurrent()
      }
    }
    nextBtn.setOnClickListener {
      if (currentIndex < files.lastIndex) {
        currentIndex++
        renderCurrent()
      }
    }

    renderCurrent()
    dialog.setContentView(root)
    dialog.show()
  }

  private fun openExternally(activity: FragmentActivity, file: File) {
    if (!file.isFile) return
    val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
    val mime = MimeTypeMap.getSingleton()
      .getMimeTypeFromExtension(file.extension.lowercase(Locale.ROOT)) ?: "*/*"
    val intent = Intent(Intent.ACTION_VIEW).apply {
      setDataAndType(uri, mime)
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    runCatching { activity.startActivity(Intent.createChooser(intent, file.name)) }
  }

  private fun shareExistingFile(activity: FragmentActivity, file: File) {
    if (!file.isFile) return
    val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
    val mime = MimeTypeMap.getSingleton()
      .getMimeTypeFromExtension(file.extension.lowercase(Locale.ROOT)) ?: "*/*"
    val intent = Intent(Intent.ACTION_SEND).apply {
      type = mime
      putExtra(Intent.EXTRA_STREAM, uri)
      addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    runCatching { activity.startActivity(Intent.createChooser(intent, file.name)) }
  }
}

internal object AndroidHitchMonitor {
  private const val PREFS_NAME = "com.t3tools.nitrotrial.hitches"
  private const val KEY_ENABLED = "hitch_recording_enabled"
  private const val HITCH_THRESHOLD_MS = 16.7
  private const val SEVERE_HITCH_MS = 50.0

  private val lock = Any()
  private val handler = Handler(Looper.getMainLooper())
  private var aggregator: FrameMetricsAggregator? = null
  private var attachedActivity: FragmentActivity? = null
  private var frameListener: Window.OnFrameMetricsAvailableListener? = null
  private var startedAtMs = 0L
  private var totalFrames = 0L
  private var hitchFrames = 0L
  private var severeHitchFrames = 0L
  private var totalHitchExcessMs = 0.0
  private var worstFrameMs = 0.0
  private val recentWorst = ArrayDeque<Double>()

  fun isEnabled(context: Context): Boolean =
    context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE).getBoolean(KEY_ENABLED, false)

  fun setEnabled(context: Context, activity: FragmentActivity?, enabled: Boolean) {
    context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .edit().putBoolean(KEY_ENABLED, enabled).apply()
    if (enabled) {
      if (activity != null) attach(activity)
    } else {
      detach()
    }
  }

  fun attach(activity: FragmentActivity) {
    if (!isEnabled(activity)) return
    handler.post {
      synchronized(lock) {
        if (attachedActivity === activity) return@post
        detachLocked()
        val agg = FrameMetricsAggregator(FrameMetricsAggregator.TOTAL_DURATION)
        runCatching { agg.add(activity) }
        val listener = Window.OnFrameMetricsAvailableListener { _, metrics, _ ->
          val totalNs = metrics.getMetric(FrameMetrics.TOTAL_DURATION)
          if (totalNs <= 0L) return@OnFrameMetricsAvailableListener
          val ms = totalNs / 1_000_000.0
          synchronized(lock) {
            totalFrames++
            if (ms > worstFrameMs) worstFrameMs = ms
            if (ms > HITCH_THRESHOLD_MS) {
              hitchFrames++
              totalHitchExcessMs += (ms - HITCH_THRESHOLD_MS)
              if (ms > SEVERE_HITCH_MS) severeHitchFrames++
              if (recentWorst.size >= 20) recentWorst.removeFirst()
              recentWorst.addLast(ms)
            }
          }
        }
        runCatching { activity.window.addOnFrameMetricsAvailableListener(listener, handler) }
        aggregator = agg
        frameListener = listener
        attachedActivity = activity
        if (startedAtMs == 0L) startedAtMs = System.currentTimeMillis()
      }
    }
  }

  fun detach() {
    handler.post {
      synchronized(lock) { detachLocked() }
    }
  }

  fun clear() {
    synchronized(lock) {
      startedAtMs = System.currentTimeMillis()
      totalFrames = 0L
      hitchFrames = 0L
      severeHitchFrames = 0L
      totalHitchExcessMs = 0.0
      worstFrameMs = 0.0
      recentWorst.clear()
      aggregator?.reset()
    }
  }

  fun report(context: Context): String = synchronized(lock) {
    val enabled = isEnabled(context)
    val elapsedSec = if (startedAtMs > 0L) {
      max(0.001, (System.currentTimeMillis() - startedAtMs) / 1000.0)
    } else {
      0.0
    }
    val ratio = if (elapsedSec > 0.0) totalHitchExcessMs / elapsedSec else 0.0
    val worstList = recentWorst.sortedDescending().take(5)
      .joinToString(", ") { String.format(Locale.US, "%.1fms", it) }
    buildString {
      appendLine("Android FrameMetrics Hitch Report")
      appendLine("Recording: ${if (enabled) "enabled" else "disabled"}")
      appendLine(String.format(Locale.US, "Duration: %.1fs", elapsedSec))
      appendLine("Total frames: $totalFrames")
      appendLine("Hitches (>16.7ms): $hitchFrames (severe >50ms: $severeHitchFrames)")
      appendLine(String.format(Locale.US, "Hitch time ratio: %.2f ms/s", ratio))
      appendLine(String.format(Locale.US, "Worst frame: %.1f ms", worstFrameMs))
      if (worstList.isNotEmpty()) appendLine("Top recent hitches: $worstList")
    }.trimEnd()
  }

  private fun detachLocked() {
    val activity = attachedActivity
    val listener = frameListener
    if (activity != null && listener != null) {
      runCatching { activity.window.removeOnFrameMetricsAvailableListener(listener) }
    }
    runCatching { aggregator?.stop() }
    aggregator = null
    frameListener = null
    attachedActivity = null
  }
}

private val fontAssets = mutableMapOf<String, android.graphics.Typeface>()

/**
 * A font imported in JS, by its asset name: a `res/font` entry in a built app, or the file the
 * dev server's copy was written to (nitro-ui-renderer's AssetFonts, which is internal to it).
 */
internal fun loadFontAsset(context: Context, name: String): android.graphics.Typeface? {
  if (name.isEmpty()) return null
  fontAssets[name]?.let { return it }
  val id = context.resources.getIdentifier(name, "font", context.packageName)
  val typeface =
    runCatching {
      if (id != 0) {
        context.resources.getFont(id)
      } else {
        val file = java.io.File(java.io.File(context.cacheDir, "fonts"), name)
        if (file.exists()) android.graphics.Typeface.createFromFile(file) else null
      }
    }.getOrNull()
  if (typeface != null) fontAssets[name] = typeface
  return typeface
}

internal fun themeColor(context: Context, attribute: Int): Int {
  val value = android.util.TypedValue()
  context.theme.resolveAttribute(attribute, value, true)
  return if (value.resourceId != 0) context.getColor(value.resourceId) else value.data
}
