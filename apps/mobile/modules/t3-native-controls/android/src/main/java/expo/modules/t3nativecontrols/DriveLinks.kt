package com.t3tools.links

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import java.net.URI
import java.net.URISyntaxException

private val pageEntry =
  Regex("""/([a-z0-9][a-z0-9_-]{0,79})(?:/v([1-9][0-9]*))?(?:/(?:index[.]html)?)?""")

internal fun driveLinkUrl(url: String, domain: String): String? {
  if (domain.isBlank() || !url.startsWith("https://drive", ignoreCase = true)) return null
  val uri = try {
    URI(url)
  } catch (_: URISyntaxException) {
    return null
  }
  // Compare the whole authority so credentials and non-default ports cannot match.
  val host = uri.rawAuthority.lowercase().removeSuffix(":443")
  val drive = "drive.${domain.lowercase()}"
  val pages = "drive-pages.${domain.lowercase()}"
  val direct = "https://$host" + url.substringAfter(uri.rawAuthority)
  return when (host) {
    drive -> direct
    pages -> readerUrl(uri, drive) ?: direct
    else -> null
  }
}

// The reader supports revisions but cannot forward nested asset paths, queries or fragments.
private fun readerUrl(uri: URI, drive: String): String? {
  if (uri.rawQuery != null || uri.rawFragment != null) return null
  val (key, revision) = pageEntry.matchEntire(uri.rawPath)?.destructured ?: return null
  return "https://$drive/#/item/$key/read/${revision.ifEmpty { "latest" }}"
}

private fun Context.tryLaunch(intent: Intent): Boolean = try {
  startActivity(intent)
  true
} catch (_: ActivityNotFoundException) {
  false
} catch (_: SecurityException) {
  false
}

internal fun Context.openDriveLink(url: String): Boolean {
  val view = Intent(Intent.ACTION_VIEW, Uri.parse(url))
    .addCategory(Intent.CATEGORY_BROWSABLE)
    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

  // Leave the package unset for the app attempt. Pinning Chrome here would skip its WebAPK.
  if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
    val app = Intent(view).addFlags(
      Intent.FLAG_ACTIVITY_REQUIRE_NON_BROWSER or Intent.FLAG_ACTIVITY_REQUIRE_DEFAULT,
    )
    if (tryLaunch(app)) return true
  } else {
    val webApk = packageManager.queryIntentActivities(view, PackageManager.MATCH_DEFAULT_ONLY)
      .map { it.activityInfo.packageName }
      .firstOrNull { it.startsWith("org.chromium.webapk.") }
    if (webApk != null && tryLaunch(Intent(view).setPackage(webApk))) return true
  }

  return tryLaunch(view.setPackage("com.android.chrome"))
}
