package expo.modules.t3termuxbridge

import android.app.PendingIntent
import android.content.ActivityNotFoundException
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.core.content.ContextCompat
import expo.modules.interfaces.permissions.PermissionsStatus
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.Collections
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class T3TermuxBridgeModule : Module() {
  private val mainHandler = Handler(Looper.getMainLooper())
  private val nextRequestCode = AtomicInteger(1000)
  private val activeCleanups = Collections.synchronizedSet(mutableSetOf<() -> Unit>())

  override fun definition() = ModuleDefinition {
    Name("T3TermuxBridge")

    Constants("bridgeRevision" to 2)

    Function("getStatus") { readStatusMap() }

    AsyncFunction("requestRunCommandPermission") { promise: Promise ->
      requestRunCommandPermission(promise)
    }

    AsyncFunction("runCommand") {
        commandPath: String,
        arguments: List<String>,
        workdir: String?,
        background: Boolean,
        waitForResult: Boolean,
        timeoutMs: Int,
        promise: Promise ->
      handleRunCommand(commandPath, arguments, workdir, background, waitForResult, timeoutMs, promise)
    }

    Function("armServerLifecycle") { commandPath: String, arguments: List<String>, workdir: String? ->
      val context = appContext.reactContext ?: return@Function false
      TermuxLifecycleService.arm(
        context,
        TermuxRunCommandRequest(
          commandPath = commandPath,
          arguments = arguments,
          workdir = workdir,
          background = true,
        ),
      )
    }

    Function("disarmServerLifecycle") {
      val context = appContext.reactContext ?: return@Function
      TermuxLifecycleService.disarm(context)
    }

    Function("openTermuxApp") { launchTermuxApp() }

    Function("openAppSettings") { launchAppSettings() }

    OnActivityDestroys {
      val activity = appContext.currentActivity
      val context = appContext.reactContext
      if (context != null && activity != null && activity.isFinishing && !activity.isChangingConfigurations) {
        TermuxLifecycleService.dispatchStopIfArmed(context)
        TermuxLifecycleService.disarm(context)
      }
    }

    OnDestroy {
      val snapshot = synchronized(activeCleanups) { activeCleanups.toList() }
      snapshot.forEach { it.invoke() }
      activeCleanups.clear()
    }
  }

  private fun readStatusMap(): Map<String, Any?> {
    val context = appContext.reactContext
      ?: return mapOf(
        "supported" to true,
        "installed" to false,
        "hasRunCommandPermission" to false,
        "termuxVersionName" to null,
      )
    return TermuxRunCommand.getStatus(context).toMap()
  }

  private fun requestRunCommandPermission(promise: Promise) {
    val permissions = appContext.permissions
    if (permissions == null) {
      promise.resolve(mapOf("granted" to false, "status" to "unavailable", "canAskAgain" to false))
      return
    }
    permissions.askForPermissions(
      { responses ->
        val response = responses[TermuxRunCommand.PERMISSION_RUN_COMMAND]
        val status = response?.status ?: PermissionsStatus.DENIED
        promise.resolve(
          mapOf(
            "granted" to (status == PermissionsStatus.GRANTED),
            "status" to status.status,
            "canAskAgain" to (response?.canAskAgain ?: false),
          ),
        )
      },
      TermuxRunCommand.PERMISSION_RUN_COMMAND,
    )
  }

  private fun handleRunCommand(
    commandPath: String,
    arguments: List<String>,
    workdir: String?,
    background: Boolean,
    waitForResult: Boolean,
    timeoutMs: Int,
    promise: Promise,
  ) {
    val context = appContext.reactContext
    if (context == null) {
      promise.reject("E_NO_CONTEXT", "React context is unavailable.", null)
      return
    }
    val status = TermuxRunCommand.getStatus(context)
    if (!status.installed) {
      promise.reject("E_TERMUX_NOT_INSTALLED", "Termux (com.termux) is not installed.", null)
      return
    }
    if (!status.hasRunCommandPermission) {
      promise.reject(
        "E_TERMUX_PERMISSION_DENIED",
        "Missing com.termux.permission.RUN_COMMAND permission.",
        null,
      )
      return
    }
    val request = TermuxRunCommandRequest(
      commandPath = commandPath,
      arguments = arguments,
      workdir = workdir,
      background = background,
    )
    dispatchCommand(context, request, waitForResult, timeoutMs, promise)
  }

  private fun launchTermuxApp(): Boolean {
    val context = appContext.reactContext ?: return false
    val launchIntent = context.packageManager.getLaunchIntentForPackage(
      TermuxRunCommand.TERMUX_PACKAGE,
    ) ?: return false
    launchIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    return try {
      context.startActivity(launchIntent)
      true
    } catch (_: ActivityNotFoundException) {
      false
    }
  }

  private fun launchAppSettings(): Boolean {
    val context = appContext.reactContext ?: return false
    val settingsIntent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
      data = Uri.fromParts("package", context.packageName, null)
      addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    }
    return try {
      context.startActivity(settingsIntent)
      true
    } catch (_: ActivityNotFoundException) {
      false
    }
  }

  private fun dispatchCommand(
    context: Context,
    request: TermuxRunCommandRequest,
    waitForResult: Boolean,
    timeoutMs: Int,
    promise: Promise,
  ) {
    if (!waitForResult) {
      try {
        val intent = TermuxRunCommand.buildRunCommandIntent(request)
        TermuxRunCommand.startService(context, intent)
        promise.resolve(TermuxRunCommandResult(dispatched = true).toMap())
      } catch (error: Exception) {
        promise.reject("E_TERMUX_RUN_FAILED", error.message ?: "Failed to start Termux command.", error)
      }
      return
    }

    val settled = AtomicBoolean(false)
    val resultAction = "${context.packageName}.TERMUX_RESULT.${UUID.randomUUID()}"
    lateinit var cleanup: () -> Unit

    val receiver = object : BroadcastReceiver() {
      override fun onReceive(ctx: Context?, intent: Intent?) {
        if (!settled.compareAndSet(false, true)) return
        cleanup()
        promise.resolve(TermuxRunCommand.parseResultIntent(intent).toMap())
      }
    }

    val timeoutRunnable = Runnable {
      if (!settled.compareAndSet(false, true)) return@Runnable
      cleanup()
      promise.resolve(TermuxRunCommandResult(dispatched = true, timedOut = true).toMap())
    }

    cleanup = {
      mainHandler.removeCallbacks(timeoutRunnable)
      activeCleanups.remove(cleanup)
      try {
        context.unregisterReceiver(receiver)
      } catch (_: IllegalArgumentException) {
        // Receiver was already unregistered.
      }
    }

    activeCleanups.add(cleanup)
    ContextCompat.registerReceiver(
      context,
      receiver,
      IntentFilter(resultAction),
      ContextCompat.RECEIVER_EXPORTED,
    )

    // Explicit package is required for FLAG_MUTABLE PendingIntents on Android 14+ so
    // Termux can attach its result bundle.
    val callbackIntent = Intent(resultAction).setPackage(context.packageName)
    val pendingIntent = PendingIntent.getBroadcast(
      context,
      nextRequestCode.getAndIncrement(),
      callbackIntent,
      PendingIntent.FLAG_ONE_SHOT or PendingIntent.FLAG_MUTABLE,
    )

    val commandIntent = TermuxRunCommand.buildRunCommandIntent(request, pendingIntent)
    val boundedTimeout = timeoutMs.coerceIn(500, 60_000).toLong()
    mainHandler.postDelayed(timeoutRunnable, boundedTimeout)

    try {
      TermuxRunCommand.startService(context, commandIntent)
    } catch (error: Exception) {
      if (settled.compareAndSet(false, true)) {
        cleanup()
        promise.reject("E_TERMUX_RUN_FAILED", error.message ?: "Failed to start Termux command.", error)
      }
    }
  }
}
