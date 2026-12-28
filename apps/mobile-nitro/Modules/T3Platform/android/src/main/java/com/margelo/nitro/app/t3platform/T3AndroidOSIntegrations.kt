package com.margelo.nitro.app.t3platform

import android.app.AlarmManager
import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Typeface
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import android.webkit.MimeTypeMap
import androidx.core.app.Person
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
  private const val KEY_TARGET_ID = "targetId"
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

    val targetId = intent.getStringExtra(ShortcutManagerCompat.EXTRA_SHORTCUT_ID)
      ?.trim()
      ?.takeIf { it.isNotEmpty() }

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
      .apply {
        if (targetId != null) putString(KEY_TARGET_ID, targetId)
        else remove(KEY_TARGET_ID)
      }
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

  fun getTargetId(context: Context): String? =
    context.applicationContext
      .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .getString(KEY_TARGET_ID, null)
      ?.trim()
      ?.takeIf { it.isNotEmpty() }

  fun clearPayloads(context: Context) {
    context.applicationContext
      .getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
      .edit()
      .remove(KEY_PAYLOADS)
      .remove(KEY_TARGET_ID)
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
  const val SHARE_TARGET_CATEGORY = "com.t3tools.nitrotrial.category.SHARE_TARGET"
  private const val SHORTCUT_PREFS = "t3-shortcuts"
  private const val KEY_LONG_LIVED_IDS = "longLivedIds"

  private val avatarPalette = intArrayOf(
    Color.rgb(51, 112, 224),
    Color.rgb(122, 79, 214),
    Color.rgb(31, 145, 125),
    Color.rgb(209, 107, 41),
    Color.rgb(194, 64, 112),
    Color.rgb(48, 133, 173),
  )

  private val ioExecutor = Executors.newSingleThreadExecutor { r ->
    Thread(r, "t3-shortcuts").apply { isDaemon = true }
  }
  private val lock = Any()
  private var listener: Callback<(href: String) -> Unit>? = null
  private val pendingHrefs = mutableListOf<String>()
  private var lastLauncherItems: List<AppShortcutItem> = emptyList()
  private var lastDirectShareTargets: List<ShareTargetItem> = emptyList()
  private var lastPublishFingerprint: String? = null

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
      lastLauncherItems = snapshot
      publishOnExecutor(appContext)
    }
  }

  fun setDirectShareTargets(context: Context, targets: Array<ShareTargetItem>) {
    val appContext = context.applicationContext
    val snapshot = targets.toList()
    ioExecutor.execute {
      lastDirectShareTargets = snapshot
      publishOnExecutor(appContext)
    }
  }

  fun removeShareTargets(context: Context, ids: Array<String>) {
    val appContext = context.applicationContext
    val cleanIds = ids.map { it.trim() }.filter { it.isNotEmpty() }
    if (cleanIds.isEmpty()) return
    ioExecutor.execute {
      runCatching {
        ShortcutManagerCompat.removeDynamicShortcuts(appContext, cleanIds)
        ShortcutManagerCompat.removeLongLivedShortcuts(appContext, cleanIds)
      }
      val prefs = appContext.getSharedPreferences(SHORTCUT_PREFS, Context.MODE_PRIVATE)
      val existing = prefs.getStringSet(KEY_LONG_LIVED_IDS, emptySet())?.toMutableSet() ?: mutableSetOf()
      if (existing.removeAll(cleanIds.toSet())) {
        prefs.edit().putStringSet(KEY_LONG_LIVED_IDS, existing).apply()
      }
      lastPublishFingerprint = null
    }
  }

  private fun publishOnExecutor(appContext: Context) {
    val maxDynamic = ShortcutManagerCompat.getMaxShortcutCountPerActivity(appContext)
      .coerceAtLeast(1)
    val maxLauncher = maxDynamic.coerceAtMost(4)
    val directById = lastDirectShareTargets.associateBy { it.id }

    // Canonical target IDs already covered by launcher thread shortcuts so we never duplicate a bubble.
    val coveredCanonicalIds = HashSet<String>()
    val launcherShortcuts = ArrayList<ShortcutInfoCompat>()
    val longLivedIds = LinkedHashSet<String>()

    lastLauncherItems.take(maxLauncher).forEachIndexed { index, item ->
      val canonicalThreadId = canonicalThreadIdFromHref(item.href)
      val isShareTarget = item.id != "new-task" && canonicalThreadId != null
      if (canonicalThreadId != null) {
        coveredCanonicalIds.add(canonicalThreadId)
      }
      val matchingTarget = canonicalThreadId?.let { directById[it] }
      val shortcut = buildLauncherShortcut(
        appContext = appContext,
        item = item,
        rank = index,
        isShareTarget = isShareTarget,
        matchingTarget = matchingTarget,
      ) ?: return@forEachIndexed
      launcherShortcuts.add(shortcut)
      if (isShareTarget) {
        longLivedIds.add(item.id)
      }
    }

    val extraShareShortcuts = ArrayList<ShortcutInfoCompat>()
    lastDirectShareTargets
      .filter { it.id.isNotBlank() && it.id !in coveredCanonicalIds }
      .take(6)
      .forEachIndexed { index, target ->
        val shortcut = buildDirectShareShortcut(
          appContext = appContext,
          target = target,
          rank = 10 + index,
        ) ?: return@forEachIndexed
        extraShareShortcuts.add(shortcut)
        longLivedIds.add(target.id)
      }

    val fingerprint = buildString {
      launcherShortcuts.forEach { s ->
        append("L:").append(s.id).append('|').append(s.shortLabel).append('|').append(s.rank).append(';')
      }
      extraShareShortcuts.forEach { s ->
        append("S:").append(s.id).append('|').append(s.shortLabel).append('|').append(s.rank).append(';')
      }
    }
    if (fingerprint == lastPublishFingerprint) return
    lastPublishFingerprint = fingerprint

    val prefs = appContext.getSharedPreferences(SHORTCUT_PREFS, Context.MODE_PRIVATE)
    val previousIds = prefs.getStringSet(KEY_LONG_LIVED_IDS, emptySet()).orEmpty()
    val staleIds = (previousIds - longLivedIds).toList()

    runCatching {
      if (staleIds.isNotEmpty()) {
        ShortcutManagerCompat.removeDynamicShortcuts(appContext, staleIds)
        ShortcutManagerCompat.removeLongLivedShortcuts(appContext, staleIds)
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        // Push extra long-lived Direct Share targets first (higher rank numbers), then launcher
        // shortcuts in reverse rank order so launcher long-press keeps [New task, recent threads]
        // while Android 11+ retains the overflow targets in cached Sharing Shortcuts.
        for (shortcut in extraShareShortcuts.asReversed()) {
          ShortcutManagerCompat.pushDynamicShortcut(appContext, shortcut)
        }
        for (shortcut in launcherShortcuts.asReversed()) {
          ShortcutManagerCompat.pushDynamicShortcut(appContext, shortcut)
        }
      } else {
        ShortcutManagerCompat.setDynamicShortcuts(
          appContext,
          (launcherShortcuts + extraShareShortcuts).take(maxDynamic),
        )
      }
    }

    prefs.edit().putStringSet(KEY_LONG_LIVED_IDS, longLivedIds).apply()
  }

  private fun buildLauncherShortcut(
    appContext: Context,
    item: AppShortcutItem,
    rank: Int,
    isShareTarget: Boolean,
    matchingTarget: ShareTargetItem?,
  ): ShortcutInfoCompat? {
    val launchIntent = appContext.packageManager.getLaunchIntentForPackage(appContext.packageName)
      ?: return null
    launchIntent.action = Intent.ACTION_VIEW
    val cleanHref = if (item.href.startsWith("/")) item.href else "/${item.href}"
    launchIntent.data = Uri.parse("t3nitro:/$cleanHref")
    launchIntent.putExtra(EXTRA_SHORTCUT_HREF, cleanHref)
    launchIntent.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)

    val label = item.title.trim().ifBlank { "T3 Code" }
    val builder = ShortcutInfoCompat.Builder(appContext, item.id)
      .setShortLabel(label.take(25))
      .setLongLabel(label.take(60))
      .setRank(rank)
      .setIntent(launchIntent)

    if (isShareTarget) {
      val monogram = matchingTarget?.monogram?.takeIf { it.isNotBlank() } ?: deriveMonogram(label)
      val seed = matchingTarget?.avatarSeed?.takeIf { it.isNotBlank() } ?: item.id
      val avatarIcon = createAvatarIcon(monogram = monogram, seed = seed, isProject = false)
      builder
        .setCategories(setOf(SHARE_TARGET_CATEGORY))
        .setLongLived(true)
        .setIcon(avatarIcon)
        .setPerson(
          Person.Builder()
            .setName(label.take(60))
            .setKey(item.id)
            .setIcon(avatarIcon)
            .build(),
        )
    } else {
      val iconResName = when {
        item.icon == "square.and.pencil" || item.id == "new-task" -> "ic_t3_compose"
        else -> "agent_activity_mark"
      }
      val iconResId = appContext.resources.getIdentifier(iconResName, "drawable", appContext.packageName)
      if (iconResId != 0) {
        builder.setIcon(IconCompat.createWithResource(appContext, iconResId))
      }
    }
    return builder.build()
  }

  private fun buildDirectShareShortcut(
    appContext: Context,
    target: ShareTargetItem,
    rank: Int,
  ): ShortcutInfoCompat? {
    val launchIntent = appContext.packageManager.getLaunchIntentForPackage(appContext.packageName)
      ?: return null
    val href = hrefFromCanonicalTargetId(target.id) ?: "/new"
    launchIntent.action = Intent.ACTION_VIEW
    launchIntent.data = Uri.parse("t3nitro:/$href")
    launchIntent.putExtra(EXTRA_SHORTCUT_HREF, href)
    launchIntent.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)

    val label = target.title.trim().ifBlank { "T3 Code" }
    val monogram = target.monogram.trim().ifBlank { deriveMonogram(label) }
    val seed = target.avatarSeed.trim().ifBlank { target.id }
    val avatarIcon = createAvatarIcon(
      monogram = monogram,
      seed = seed,
      isProject = target.kind == "project",
    )
    return ShortcutInfoCompat.Builder(appContext, target.id)
      .setShortLabel(label.take(25))
      .setLongLabel(label.take(60))
      .setRank(rank)
      .setCategories(setOf(SHARE_TARGET_CATEGORY))
      .setLongLived(true)
      .setIntent(launchIntent)
      .setIcon(avatarIcon)
      .setPerson(
        Person.Builder()
          .setName(label.take(60))
          .setKey(target.id)
          .setIcon(avatarIcon)
          .build(),
      )
      .build()
  }

  private fun canonicalThreadIdFromHref(href: String): String? {
    val clean = href.trim()
    if (!clean.startsWith("/threads/")) return null
    val parts = clean.removePrefix("/threads/").split("/")
    if (parts.size != 2 || parts[0].isEmpty() || parts[1].isEmpty()) return null
    return "t3:thread:${parts[0]}:${parts[1]}"
  }

  private fun hrefFromCanonicalTargetId(targetId: String): String? {
    if (!targetId.startsWith("t3:")) return null
    val parts = targetId.removePrefix("t3:").split(":")
    if (parts.size != 3 || parts[1].isEmpty() || parts[2].isEmpty()) return null
    return when (parts[0]) {
      "thread" -> "/threads/${parts[1]}/${parts[2]}"
      "project" -> "/projects/${parts[1]}/${parts[2]}"
      else -> null
    }
  }

  private fun deriveMonogram(label: String): String {
    val words = label.trim().split(Regex("[\\s\\-_/.:]+")).filter { it.isNotEmpty() }
    if (words.isEmpty()) return "T3"
    if (words.size >= 2) {
      return "${words[0].first()}${words[1].first()}".uppercase(Locale.ROOT)
    }
    return words[0].take(2).uppercase(Locale.ROOT)
  }

  private fun createAvatarIcon(monogram: String, seed: String, isProject: Boolean): IconCompat {
    val size = 108
    val bitmap = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bitmap)
    var hash = 0x811c9dc5.toInt()
    for (byte in seed.toByteArray(Charsets.UTF_8)) {
      hash = (hash xor (byte.toInt() and 0xff)) * 0x01000193
    }
    val color = avatarPalette[Math.floorMod(hash, avatarPalette.size)]
    val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      this.color = color
      style = Paint.Style.FILL
    }
    canvas.drawRect(0f, 0f, size.toFloat(), size.toFloat(), bgPaint)

    val badge = monogram.take(2).ifBlank { if (isProject) "P" else "T3" }
    val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
      this.color = Color.WHITE
      textAlign = Paint.Align.CENTER
      typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
      textSize = if (badge.length <= 1) 44f else 36f
    }
    val metrics = textPaint.fontMetrics
    val baseline = size / 2f - (metrics.ascent + metrics.descent) / 2f
    canvas.drawText(badge, size / 2f, baseline, textPaint)
    return IconCompat.createWithAdaptiveBitmap(bitmap)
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
