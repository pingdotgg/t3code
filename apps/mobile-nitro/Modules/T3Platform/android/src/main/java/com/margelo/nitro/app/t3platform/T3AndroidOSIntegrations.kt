package com.margelo.nitro.app.t3platform

import android.app.AlarmManager
import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.util.Locale
import java.util.UUID
import java.util.concurrent.Executors

internal object T3AndroidWidgetStore {
  const val PREFS_NAME = "t3-widgets"
  const val EXPIRY_PREFS_NAME = "t3-widget-expiry"
  const val ACTION_EXPIRE_PREFIX = "com.t3tools.nitrotrial.WIDGET_EXPIRE."
  const val EXTRA_KIND = "com.t3tools.nitrotrial.WIDGET_KIND"
  const val EXTRA_DEADLINES = "com.t3tools.nitrotrial.WIDGET_DEADLINES"

  private val ioExecutor = Executors.newSingleThreadExecutor { r ->
    Thread(r, "t3-widget-sync").apply { isDaemon = true }
  }
  private val lock = Any()
  private val lastJsonByKind = HashMap<String, String>()

  fun setWidgetSnapshot(
    context: Context,
    kind: String,
    json: String,
    expiryTimestampsMs: DoubleArray,
  ) {
    val changed = synchronized(lock) {
      if (lastJsonByKind[kind] == json) false
      else {
        lastJsonByKind[kind] = json
        true
      }
    }
    if (!changed) return

    val appContext = context.applicationContext
    val deadlines = expiryTimestampsMs.map { it.toLong() }.toLongArray()
    ioExecutor.execute {
      appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        .edit()
        .putString(kind, json)
        .apply()
      refreshWidget(appContext, kind)
      scheduleExpiries(appContext, kind, deadlines)
    }
  }

  fun refreshWidget(context: Context, kind: String) {
    val provider = providerComponent(context, kind) ?: return
    val manager = AppWidgetManager.getInstance(context)
    val ids = manager.getAppWidgetIds(provider)
    if (ids.isNotEmpty()) {
      context.sendBroadcast(
        Intent(AppWidgetManager.ACTION_APPWIDGET_UPDATE)
          .setComponent(provider)
          .putExtra(AppWidgetManager.EXTRA_APPWIDGET_IDS, ids),
      )
    }
  }

  fun hasInstalledWidget(context: Context, kind: String): Boolean {
    val provider = providerComponent(context, kind) ?: return false
    return AppWidgetManager.getInstance(context).getAppWidgetIds(provider).isNotEmpty()
  }

  fun scheduleExpiries(context: Context, kind: String, deadlines: LongArray) {
    val now = System.currentTimeMillis()
    val pending = deadlines.filter { it > now }.distinct().sorted()
    val stored = context.getSharedPreferences(EXPIRY_PREFS_NAME, Context.MODE_PRIVATE).edit()
    if (pending.isEmpty()) {
      stored.remove(kind)
    } else {
      stored.putString(kind, pending.joinToString(","))
    }
    stored.apply()

    val receiver = ComponentName(context.packageName, "${context.packageName}.T3WidgetExpiryReceiver")
    val intent = Intent("$ACTION_EXPIRE_PREFIX$kind")
      .setComponent(receiver)
      .putExtra(EXTRA_KIND, kind)
      .putExtra(EXTRA_DEADLINES, pending.drop(1).toLongArray())
    val operation = PendingIntent.getBroadcast(
      context,
      kind.hashCode(),
      intent,
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
    val alarms = context.getSystemService(AlarmManager::class.java) ?: return
    alarms.cancel(operation)
    val next = pending.firstOrNull() ?: return
    alarms.set(AlarmManager.RTC, next, operation)
  }

  private fun providerComponent(context: Context, kind: String): ComponentName? {
    val className = when (kind) {
      "SubscriptionUsage" -> "${context.packageName}.SubscriptionUsageWidgetProvider"
      "AgentActivity" -> "${context.packageName}.AgentActivityWidgetProvider"
      "HomeWidget" -> "${context.packageName}.HomeWidgetProvider"
      else -> return null
    }
    return ComponentName(context.packageName, className)
  }
}

internal object T3AndroidIncomingShareStore {
  private const val PREFS_NAME = "t3-incoming-share"
  private const val KEY_PAYLOADS = "payloads"
  private const val SHARE_REL_DIR = "incoming-share"
  // Keep in sync with PROVIDER_SEND_TURN_MAX_FILE_BYTES in packages/contracts/src/chatAttachment.ts.
  private const val MAX_FILE_BYTES = 50L * 1024 * 1024

  private val lock = Any()
  private var listener: Callback<() -> Unit>? = null
  private var hasPendingEvent = false

  fun setListener(next: Callback<() -> Unit>?) {
    val notifyNow = synchronized(lock) {
      listener = next
      if (next != null && hasPendingEvent) {
        hasPendingEvent = false
        true
      } else {
        false
      }
    }
    if (notifyNow) next?.callAndForget()
  }

  fun handleIntent(context: Context, intent: Intent): Boolean {
    val action = intent.action
    if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) return false

    val appContext = context.applicationContext
    val batchId = UUID.randomUUID().toString().lowercase()
    val payloads = ArrayList<IncomingSharePayload>()

    val sharedText = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()?.trim()
    if (!sharedText.isNullOrEmpty()) {
      val isUrl = sharedText.startsWith("http://") || sharedText.startsWith("https://")
      payloads.add(
        IncomingSharePayload(
          shareType = if (isUrl && !sharedText.contains(' ') && !sharedText.contains('\n')) "url" else "text",
          value = sharedText,
          mimeType = intent.type ?: "text/plain",
          originalName = "",
          sizeBytes = -1.0,
        ),
      )
    }

    val uris = ArrayList<Uri>()
    if (action == Intent.ACTION_SEND) {
      extractSingleStreamUri(intent)?.let { uris.add(it) }
    } else if (action == Intent.ACTION_SEND_MULTIPLE) {
      uris.addAll(extractMultipleStreamUris(intent))
    }

    if (uris.isNotEmpty()) {
      val rootDir = File(File(appContext.cacheDir, "t3code"), SHARE_REL_DIR)
      pruneStaleBatches(rootDir)
      val batchDir = File(rootDir, batchId).apply { mkdirs() }
      uris.forEachIndexed { index, uri ->
        copyUriToBatch(appContext, uri, intent.type, batchDir, index)?.let { payloads.add(it) }
      }
    }

    if (payloads.isEmpty()) return false

    val array = JSONArray()
    for (item in payloads) {
      array.put(
        JSONObject().apply {
          put("shareType", item.shareType)
          put("value", item.value)
          put("mimeType", item.mimeType)
          put("originalName", item.originalName)
          put("sizeBytes", item.sizeBytes)
        },
      )
    }
    appContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .edit()
      .putString(KEY_PAYLOADS, array.toString())
      .apply()

    val target = synchronized(lock) {
      val current = listener
      if (current == null) {
        hasPendingEvent = true
        null
      } else {
        current
      }
    }
    target?.callAndForget()
    return true
  }

  fun getPayloads(context: Context): Array<IncomingSharePayload> {
    val raw = context.applicationContext
      .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .getString(KEY_PAYLOADS, null) ?: return emptyArray()
    return runCatching {
      val arr = JSONArray(raw)
      Array(arr.length()) { i ->
        val obj = arr.getJSONObject(i)
        IncomingSharePayload(
          shareType = obj.optString("shareType", "file"),
          value = obj.optString("value", ""),
          mimeType = obj.optString("mimeType", ""),
          originalName = obj.optString("originalName", ""),
          sizeBytes = obj.optDouble("sizeBytes", -1.0),
        )
      }
    }.getOrDefault(emptyArray())
  }

  fun clearPayloads(context: Context) {
    context.applicationContext
      .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .edit()
      .remove(KEY_PAYLOADS)
      .apply()
  }

  fun removeOwnedFile(context: Context, uriString: String) {
    if (!uriString.startsWith("file:")) return
    val parsed = runCatching { Uri.parse(uriString) }.getOrNull() ?: return
    val path = parsed.path ?: return
    val target = File(path).canonicalFile
    val ownedRoot = File(File(context.applicationContext.cacheDir, "t3code"), SHARE_REL_DIR).canonicalFile
    val prefix = if (ownedRoot.path.endsWith(File.separator)) ownedRoot.path else ownedRoot.path + File.separator
    if (target.path.startsWith(prefix) && target.path.length > prefix.length) {
      target.delete()
    }
  }

  @Suppress("DEPRECATION")
  private fun extractSingleStreamUri(intent: Intent): Uri? =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
    } else {
      intent.getParcelableExtra(Intent.EXTRA_STREAM)
    }

  @Suppress("DEPRECATION")
  private fun extractMultipleStreamUris(intent: Intent): List<Uri> =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java).orEmpty()
    } else {
      intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM).orEmpty()
    }

  private fun pruneStaleBatches(root: File) {
    val cutoff = System.currentTimeMillis() - 24 * 60 * 60 * 1000L
    root.listFiles()?.forEach { child ->
      if (child.lastModified() < cutoff) child.deleteRecursively()
    }
  }

  private fun copyUriToBatch(
    context: Context,
    uri: Uri,
    fallbackMime: String?,
    batchDir: File,
    index: Int,
  ): IncomingSharePayload? {
    val resolver = context.contentResolver
    val mime = resolver.getType(uri)
      ?: fallbackMime?.takeUnless { it == "*/*" }
      ?: "application/octet-stream"
    val shareType = when {
      mime.startsWith("image/") -> "image"
      mime.startsWith("video/") -> "video"
      mime.startsWith("audio/") -> "audio"
      else -> "file"
    }
    var displayName: String? = null
    runCatching {
      resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
        if (cursor.moveToFirst()) {
          val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
          if (idx >= 0) displayName = cursor.getString(idx)
        }
      }
    }
    val ext = MimeTypeMap.getSingleton().getExtensionFromMimeType(mime)
      ?: if (shareType == "image") "png" else "bin"
    val safeName = (displayName?.trim()?.takeIf { it.isNotEmpty() }
      ?: "shared-$shareType-${index + 1}.$ext")
      .replace('/', '_')
      .replace(':', '_')
    val dest = File(batchDir, "$index-$safeName")
    // The importer (T3UIKit's AttachmentImporter) knows the staged file only by its extension, and
    // shrinks an image to fit. Providers may report an image as a generic type.
    val isImage = MimeTypeMap.getSingleton()
      .getMimeTypeFromExtension(safeName.substringAfterLast('.', "").lowercase(Locale.ROOT))
      ?.startsWith("image/") == true
    val copied = runCatching {
      resolver.openInputStream(uri)?.use { input ->
        FileOutputStream(dest).use { output ->
          if (isImage) input.copyTo(output)
          else copyAtMost(input, output, MAX_FILE_BYTES + 1)
        }
        true
      } ?: false
    }.getOrDefault(false)
    if (!copied || !dest.isFile) {
      dest.delete()
      return null
    }
    val sizeBytes = dest.length()
    val tooLarge = !isImage && sizeBytes > MAX_FILE_BYTES
    if (tooLarge) dest.delete()
    return IncomingSharePayload(
      shareType = if (tooLarge) "too-large" else shareType,
      value = Uri.fromFile(dest).toString(),
      mimeType = mime,
      originalName = safeName,
      sizeBytes = sizeBytes.toDouble(),
    )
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
}

internal object T3AndroidAppShortcutsStore {
  const val EXTRA_SHORTCUT_HREF = "com.t3tools.nitrotrial.SHORTCUT_HREF"

  private val ioExecutor = Executors.newSingleThreadExecutor { r ->
    Thread(r, "t3-shortcuts").apply { isDaemon = true }
  }
  private val lock = Any()
  private var listener: Callback<(href: String) -> Unit>? = null
  private val pendingHrefs = mutableListOf<String>()

  fun emitShortcut(href: String) {
    if (href.isBlank()) return
    val target = synchronized(lock) {
      val current = listener
      if (current == null) {
        pendingHrefs.add(href)
        null
      } else {
        current
      }
    }
    target?.callAndForget(href)
  }

  fun setListener(next: Callback<(href: String) -> Unit>?) {
    val queued = synchronized(lock) {
      listener = next
      if (next == null || pendingHrefs.isEmpty()) emptyList()
      else pendingHrefs.toList().also { pendingHrefs.clear() }
    }
    if (next != null) {
      for (href in queued) next.callAndForget(href)
    }
  }

  fun setShortcuts(context: Context, items: Array<AppShortcutItem>) {
    val appContext = context.applicationContext
    val snapshot = items.toList()
    ioExecutor.execute {
      val maxCount = ShortcutManagerCompat.getMaxShortcutCountPerActivity(appContext)
        .coerceAtLeast(1)
        .coerceAtMost(4)
      val shortcuts = snapshot.take(maxCount).mapNotNull { item ->
        val launchIntent = appContext.packageManager.getLaunchIntentForPackage(appContext.packageName)
          ?: return@mapNotNull null
        launchIntent.action = Intent.ACTION_VIEW
        val cleanHref = if (item.href.startsWith("/")) item.href else "/${item.href}"
        launchIntent.data = Uri.parse("t3nitro:/$cleanHref")
        launchIntent.putExtra(EXTRA_SHORTCUT_HREF, cleanHref)
        launchIntent.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)

        val iconResName = when {
          item.icon == "square.and.pencil" || item.id == "new-task" -> "ic_t3_compose"
          else -> "agent_activity_mark"
        }
        val iconResId = appContext.resources.getIdentifier(iconResName, "drawable", appContext.packageName)
        val builder = ShortcutInfoCompat.Builder(appContext, item.id)
          .setShortLabel(item.title.take(25).ifBlank { "base-layer" })
          .setLongLabel(item.title.take(60).ifBlank { "base-layer" })
          .setIntent(launchIntent)
        if (iconResId != 0) {
          builder.setIcon(IconCompat.createWithResource(appContext, iconResId))
        }
        builder.build()
      }
      runCatching {
        ShortcutManagerCompat.setDynamicShortcuts(appContext, shortcuts)
      }
    }
  }
}

/** Home Screen widget actions for JS, as `{ id, request }` envelopes like iOS App Intents. */
internal object T3AndroidIntentStore {
  private val lock = Any()
  private var listener: Callback<(envelopeJson: String) -> Unit>? = null
  private val pending = mutableListOf<String>()

  fun emit(requestJson: String) {
    val request = runCatching { JSONObject(requestJson) }.getOrNull() ?: return
    val envelope = JSONObject().put("id", UUID.randomUUID().toString()).put("request", request).toString()
    val target = synchronized(lock) {
      listener ?: run {
        pending.add(envelope)
        null
      }
    }
    target?.callAndForget(envelope)
  }

  fun setListener(next: Callback<(envelopeJson: String) -> Unit>?) {
    val queued = synchronized(lock) {
      listener = next
      if (next == null || pending.isEmpty()) emptyList()
      else pending.toList().also { pending.clear() }
    }
    if (next != null) for (envelope in queued) next.callAndForget(envelope)
  }
}

/** Taps on interactive Home Screen widgets that JS has not synced yet; the widget provider writes them. */
object T3AndroidHomeWidgetEdits {
  private const val PREFS = "t3-widgets"
  const val KEY = "HomeWidget.edits"
  private val lock = Any()

  fun read(context: Context): JSONObject = synchronized(lock) {
    context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(KEY, null)
      ?.let { runCatching { JSONObject(it) }.getOrNull() } ?: JSONObject()
  }

  fun update(context: Context, change: (JSONObject) -> Unit) = synchronized(lock) {
    val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
    val edits = prefs.getString(KEY, null)?.let { runCatching { JSONObject(it) }.getOrNull() }
      ?: JSONObject()
    change(edits)
    prefs.edit().putString(KEY, edits.toString()).commit()
  }
}
