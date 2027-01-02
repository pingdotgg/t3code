// Linked only into mobile:experiment's test builds (see ../../README.md).
// Starts the bundle that <external files>/mobile-experiment/request.json names, and writes what only
// native code can see to <run>/native.jsonl beside it, where adb can read it, in wall-clock ms.
package com.t3tools.experiment

import android.app.Activity
import android.app.Application
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.FileObserver
import android.os.Handler
import android.os.HandlerThread
import android.os.PowerManager
import android.os.Process
import android.os.SystemClock
import android.view.FrameMetrics
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.Executors
import org.json.JSONObject

private const val FOLDER = "mobile-experiment"

class Recorder : ContentProvider() {
  override fun onCreate(): Boolean {
    val context = requireNotNull(context)
    val root = File(context.getExternalFilesDir(null), FOLDER)
    // JS can only read and write inside the app's own storage.
    val internal = File(context.filesDir, FOLDER)
    val text = runCatching { File(root, "request.json").readText() }.getOrNull()
    if (text == null) {
      // The experiment is over. JS would still find its last request here.
      internal.deleteRecursively()
      return true
    }
    val request = JSONObject(text)
    val run = request.getString("run")
    if (request.getInt("bundle") > 0) bundle = "index-${request.getInt("bundle")}.android.bundle"

    val own = File(internal, run).apply { mkdirs() }
    File(internal, "request.json").writeText(text)
    writer.execute { open(File(root, run), own) }
    record(
      "process",
      System.currentTimeMillis() -
        (SystemClock.elapsedRealtime() - Process.getStartElapsedRealtime()),
      "shell" to
        runCatching { context.assets.open("t3-experiment.json").bufferedReader().readText() }
          .map { JSONObject(it).getString("shell") }
          .getOrDefault("unknown"),
      "thermal" to
        if (Build.VERSION.SDK_INT >= 29)
          (context.getSystemService(Context.POWER_SERVICE) as PowerManager).currentThermalStatus
        else null,
      "os" to "Android ${Build.VERSION.RELEASE}",
    )
    (context.applicationContext as Application).registerActivityLifecycleCallbacks(Activities())
    // Each run is pulled before the next, so only this one is needed.
    writer.execute {
      for (folder in listOf(root, internal)) {
        folder.listFiles { file -> file.isDirectory && file.name != run }
          ?.forEach { it.deleteRecursively() }
      }
    }
    return true
  }

  override fun query(
    uri: Uri,
    projection: Array<out String>?,
    selection: String?,
    selectionArgs: Array<out String>?,
    sortOrder: String?,
  ) = null

  override fun getType(uri: Uri): String? = null

  override fun insert(uri: Uri, values: ContentValues?): Uri? = null

  override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?) = 0

  override fun update(
    uri: Uri,
    values: ContentValues?,
    selection: String?,
    selectionArgs: Array<out String>?,
  ) = 0

  companion object {
    /** MainApplication starts this asset in test builds. */
    @JvmStatic
    var bundle = "index.android.bundle"
      private set

    private val writer = Executors.newSingleThreadExecutor()
    private lateinit var output: FileOutputStream
    private var copies: FileObserver? = null

    internal fun record(event: String, at: Long, vararg data: Pair<String, Any?>) {
      writer.execute {
        val line = JSONObject().put("e", event).put("t", at)
        for ((key, value) in data) line.putOpt(key, value)
        output.write("$line\n".toByteArray())
      }
    }

    private fun open(shared: File, own: File) {
      shared.mkdirs()
      // A second process of the same run adds to the file, which makes the run invalid.
      output = FileOutputStream(File(shared, "native.jsonl"), true)
      @Suppress("DEPRECATION")
      copies =
        object : FileObserver(own.path, CLOSE_WRITE) {
          override fun onEvent(event: Int, name: String?) {
            if (name == null) return
            writer.execute { File(own, name).copyTo(File(shared, name), overwrite = true) }
          }
        }
      copies?.startWatching()
    }
  }
}

private class Activities : Application.ActivityLifecycleCallbacks {
  private var started = 0
  private var left = false
  private var watched = false
  private var drawn = false

  private fun state(name: String) =
    Recorder.record("app", System.currentTimeMillis(), "state" to name)

  /** expo-splash-screen cancels every draw until it hides, so the first frame is the app's. */
  override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {
    if (watched) return
    watched = true
    val thread = HandlerThread("t3-first-frame").apply { start() }
    activity.window.addOnFrameMetricsAvailableListener(
      { _, metrics, _ ->
        if (drawn) return@addOnFrameMetricsAvailableListener
        drawn = true
        val endsAt =
          metrics.getMetric(FrameMetrics.INTENDED_VSYNC_TIMESTAMP) +
            metrics.getMetric(FrameMetrics.TOTAL_DURATION)
        Recorder.record(
          "firstFrame",
          System.currentTimeMillis() - (System.nanoTime() - endsAt) / 1_000_000,
        )
      },
      Handler(thread.looper),
    )
  }

  override fun onActivityStarted(activity: Activity) {
    if (started++ == 0 && left) state("willEnterForeground")
  }

  override fun onActivityResumed(activity: Activity) = state("didBecomeActive")

  override fun onActivityPaused(activity: Activity) = state("willResignActive")

  override fun onActivityStopped(activity: Activity) {
    if (--started > 0) return
    left = true
    state("didEnterBackground")
  }

  override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) = Unit

  override fun onActivityDestroyed(activity: Activity) = Unit
}
