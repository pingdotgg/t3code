package com.margelo.nitro.app.t3platform

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.util.Log
import com.margelo.nitro.core.Callback
import com.margelo.nitro.core.callAndForget
import com.margelo.nitro.renderer.AndroidHost
import com.margelo.nitroui.runtime.BuildConfig
import com.margelo.nitroui.runtime.JSRuntime
import com.t3tools.agentalerts.AgentAlerts
import com.t3tools.agentalerts.BackgroundTaskService

internal val agentAlerts =
  AgentAlerts(T3BackgroundService::class.java, T3AlertActionReceiver::class.java)

class T3AlertActionReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) = agentAlerts.pressed(context, intent)
}

class T3BackgroundService : BackgroundTaskService() {
  override val alerts get() = agentAlerts

  override fun start(runId: String, request: String) =
    T3BackgroundRuntime.run(applicationContext, runId, request)

  override fun stopped(runId: String) = T3BackgroundRuntime.done(runId)
}

/**
 * Hands background requests to the app's JavaScript. Without an Activity there is none, so this
 * runs the bundle in a runtime of its own. Nitro UI allows one runtime at a time, so that one ends
 * when an Activity starts, and the Activity's JavaScript gets the open requests again.
 */
object T3BackgroundRuntime {
  private const val IDLE_MS = 2_000L

  private val main = Handler(Looper.getMainLooper())
  private val waiting = LinkedHashMap<String, String>()
  private var listener: Callback<(runId: String, request: String) -> Unit>? = null
  private var runtime: JSRuntime? = null
  private var hasActivity = false
  private lateinit var application: Context
  private val closeWhenIdle = Runnable { if (waiting.isEmpty()) close() }

  /** Whether the running JavaScript has no Activity to draw in. */
  val isBackground: Boolean
    get() = runtime != null

  internal fun run(context: Context, runId: String, request: String) {
    application = context.applicationContext
    waiting[runId] = request
    main.removeCallbacks(closeWhenIdle)
    val running = listener
    if (running != null) running.callAndForget(runId, request) else start()
  }

  internal fun done(runId: String) {
    waiting.remove(runId)
    // JavaScript may still be saving what it just did.
    if (runtime != null) main.postDelayed(closeWhenIdle, IDLE_MS)
  }

  internal fun setListener(next: Callback<(runId: String, request: String) -> Unit>?) {
    listener = next
    if (next != null) for ((runId, request) in waiting) next.callAndForget(runId, request)
  }

  /** Call before the Activity starts its own JavaScript. */
  fun activityStarting() {
    close()
    hasActivity = true
  }

  /** Call once the Activity's JavaScript has ended with it. */
  fun activityEnded() {
    hasActivity = false
    listener = null
    start()
  }

  private fun start() {
    if (runtime != null || hasActivity || waiting.isEmpty()) return
    if (BuildConfig.DEBUG) {
      // Debug JavaScript comes from a dev server, which someone picks on screen.
      for (runId in waiting.keys) BackgroundTaskService.finish(runId, """{"retry":false}""")
      return
    }
    try {
      // MainActivity loads this first for the same reason: the runtime links to it by name.
      System.loadLibrary("ghostty-vt")
      AndroidHost.attachBackground(application)
      val started = JSRuntime(application)
      runtime = started
      started.evaluateAsset(application.assets, "main.js")
    } catch (error: Throwable) {
      Log.e("T3Background", "Could not start JavaScript", error)
      close()
      for (runId in waiting.keys) BackgroundTaskService.finish(runId, "{}")
    }
  }

  private fun close() {
    main.removeCallbacks(closeWhenIdle)
    val ended = runtime ?: return
    runtime = null
    listener = null
    AndroidHost.clearSession()
    ended.close()
  }
}
