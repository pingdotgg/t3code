package com.t3tools.agentalerts

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PersistableBundle
import org.json.JSONObject

/**
 * Runs the app's JavaScript for one task while no screen shows.
 *
 * Android stops a hidden app's timers and soon freezes its process, so work that has to reconnect
 * or try again stalls until the app opens. A running job prevents both, and Android starts the
 * process again for a job whose app has died.
 */
abstract class BackgroundTaskService : JobService() {
  private class Run(val service: BackgroundTaskService, val params: JobParameters, id: String) {
    val limit = Runnable { end(id, JSONObject()) }
    val tag: String? = params.extras.getString(TAG)
  }

  protected abstract val alerts: AgentAlerts

  /** Hands [request] to JavaScript, which starts first if it is not running. */
  protected abstract fun start(runId: String, request: String)

  /** Nothing waits for [runId] anymore. */
  protected open fun stopped(runId: String) = Unit

  final override fun onStartJob(params: JobParameters): Boolean {
    val runId = "${params.jobId}:${++started}"
    val run = Run(this, params, runId)
    synchronized(runs) { runs[runId] = run }
    main.postDelayed(run.limit, if (run.tag == null) SEND_LIMIT_MS else ALERT_LIMIT_MS)
    start(runId, params.extras.getString(REQUEST).orEmpty())
    return true
  }

  final override fun onStopJob(params: JobParameters): Boolean {
    val runId = synchronized(runs) {
      runs.keys.firstOrNull { runs[it]?.params?.jobId == params.jobId }
    } ?: return false
    take(runId)
    // Android withdrew the job, for example because the network went away. Run it again later.
    return true
  }

  // The connection notices network changes itself. The default only logs that nothing handles them.
  final override fun onNetworkChanged(params: JobParameters) = Unit

  companion object {
    private const val REQUEST = "request"
    private const val TAG = "tag"
    private const val ALERT = "alert"
    private const val SEND_JOB = 0x54330000
    private const val ALERT_JOBS = 0x54340000

    // JavaScript gives up earlier and says so. These are for JavaScript that never answers.
    private const val SEND_LIMIT_MS = 60_000L
    private const val ALERT_LIMIT_MS = 40_000L

    private val main = Handler(Looper.getMainLooper())
    private val runs = LinkedHashMap<String, Run>()
    private var started = 0

    // A message queued just as a run ends would otherwise be left without a job.
    private var sendAgain = false

    /** JavaScript's answer to the request it got for [runId]. Safe to call on any thread. */
    @JvmStatic
    fun finish(runId: String, result: String) {
      val answer = runCatching { JSONObject(result) }.getOrDefault(JSONObject())
      main.post { end(runId, answer) }
    }

    private fun take(runId: String): Run? {
      val run = synchronized(runs) { runs.remove(runId) } ?: return null
      main.removeCallbacks(run.limit)
      run.service.stopped(runId)
      return run
    }

    private fun end(runId: String, result: JSONObject) {
      val run = take(runId) ?: return
      if (run.tag == null) {
        // No answer is no proof that everything went out.
        run.service.jobFinished(run.params, result.optBoolean("retry", true))
        if (sendAgain) sendLater(run.service, run.service.javaClass)
        return
      }
      val alert = run.params.extras.getString(ALERT).orEmpty()
      run.service.alerts.finished(run.service, run.tag, alert, result) {
        run.service.jobFinished(run.params, false)
      }
    }

    /**
     * Delivers unsent messages now if there is a network, else once there is one. The job outlives
     * the app and a restart of the phone.
     */
    @JvmStatic
    fun sendLater(context: Context, service: Class<out BackgroundTaskService>) {
      sendAgain = synchronized(runs) { runs.values.any { it.tag == null } }
      if (sendAgain) return
      val request = PersistableBundle().apply { putString(REQUEST, """{"kind":"send"}""") }
      schedule(
        context,
        JobInfo.Builder(SEND_JOB, ComponentName(context, service))
          .setExtras(request)
          .setPersisted(true)
      )
    }

    @JvmStatic
    fun nothingToSend(context: Context) {
      sendAgain = false
      // A run in progress ends itself.
      if (synchronized(runs) { runs.values.any { it.tag == null } }) return
      context.getSystemService(JobScheduler::class.java).cancel(SEND_JOB)
    }

    /** Runs [request] for one alert, in place of any other request for that alert. */
    internal fun runForAlert(
      context: Context,
      service: Class<out BackgroundTaskService>,
      tag: String,
      alert: String,
      request: JSONObject
    ) {
      val extras = PersistableBundle().apply {
        putString(REQUEST, request.toString())
        putString(TAG, tag)
        putString(ALERT, alert)
      }
      val id = ALERT_JOBS or (tag.hashCode() and 0xFFFF)
      schedule(context, JobInfo.Builder(id, ComponentName(context, service)).setExtras(extras))
    }

    internal fun cancelAlertJobs(context: Context, service: Class<out BackgroundTaskService>) {
      val scheduler = context.getSystemService(JobScheduler::class.java)
      for (job in scheduler.allPendingJobs) {
        if (job.id != SEND_JOB && job.service.className == service.name) scheduler.cancel(job.id)
      }
    }

    private fun schedule(context: Context, job: JobInfo.Builder) {
      job.setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
      val scheduler = context.getSystemService(JobScheduler::class.java)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        val result = scheduler.schedule(job.setExpedited(true).build())
        if (result == JobScheduler.RESULT_SUCCESS) return
        // The day's allowance of immediate jobs is used up. An ordinary one still runs.
        job.setExpedited(false)
      }
      scheduler.schedule(job.build())
    }
  }
}
