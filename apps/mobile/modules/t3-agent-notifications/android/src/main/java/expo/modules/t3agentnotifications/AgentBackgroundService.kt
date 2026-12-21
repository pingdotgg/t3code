package expo.modules.t3agentnotifications

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.os.Bundle
import com.facebook.react.ReactApplication
import com.facebook.react.ReactInstanceEventListener
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import com.t3tools.agentalerts.AgentAlerts
import com.t3tools.agentalerts.BackgroundTaskService

internal val agentAlerts =
  AgentAlerts(AgentBackgroundService::class.java, AgentAlertActionReceiver::class.java)

class AgentAlertActionReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) = agentAlerts.pressed(context, intent)
}

/** React Native pauses timers with the last screen unless a headless task runs, so each run is one. */
class AgentBackgroundService : BackgroundTaskService() {
  override val alerts get() = agentAlerts
  private val tasks = HashMap<String, Pair<ReactContext, Int>>()

  override fun start(runId: String, request: String) {
    val host = checkNotNull((application as ReactApplication).reactHost)
    val running = host.currentReactContext
    if (running != null) return startTask(running, runId, request)
    if (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE != 0) {
      // A development build has no JavaScript until someone picks a server.
      return finish(runId, """{"retry":false}""")
    }
    host.addReactInstanceEventListener(
      object : ReactInstanceEventListener {
        override fun onReactContextInitialized(context: ReactContext) {
          host.removeReactInstanceEventListener(this)
          UiThreadUtil.runOnUiThread { startTask(context, runId, request) }
        }
      }
    )
    host.start()
  }

  private fun startTask(context: ReactContext, runId: String, request: String) {
    val data = Bundle().apply {
      putString("runId", runId)
      putString("request", request)
    }
    val task = HeadlessJsTaskConfig("T3BackgroundTask", Arguments.fromBundle(data), 0, true)
    tasks[runId] = context to HeadlessJsTaskContext.getInstance(context).startTask(task)
  }

  override fun stopped(runId: String) {
    val (context, task) = tasks.remove(runId) ?: return
    HeadlessJsTaskContext.getInstance(context).finishTask(task)
  }
}
