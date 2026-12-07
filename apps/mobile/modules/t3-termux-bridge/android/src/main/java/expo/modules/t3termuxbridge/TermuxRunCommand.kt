package expo.modules.t3termuxbridge

import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.core.content.ContextCompat

data class TermuxStatus(
  val installed: Boolean,
  val hasRunCommandPermission: Boolean,
  val termuxVersionName: String?,
) {
  fun toMap(): Map<String, Any?> = mapOf(
    "supported" to true,
    "installed" to installed,
    "hasRunCommandPermission" to hasRunCommandPermission,
    "termuxVersionName" to termuxVersionName,
  )
}

data class TermuxRunCommandRequest(
  val commandPath: String,
  val arguments: List<String> = emptyList(),
  val workdir: String? = null,
  val background: Boolean = true,
  val sessionAction: String? = null,
)

data class TermuxRunCommandResult(
  val dispatched: Boolean,
  val timedOut: Boolean = false,
  val exitCode: Int? = null,
  val stdout: String = "",
  val stderr: String = "",
  val errCode: Int? = null,
  val errMsg: String? = null,
) {
  fun toMap(): Map<String, Any?> = mapOf(
    "dispatched" to dispatched,
    "timedOut" to timedOut,
    "exitCode" to exitCode,
    "stdout" to stdout,
    "stderr" to stderr,
    "errCode" to errCode,
    "errMsg" to errMsg,
  )
}

object TermuxRunCommand {
  const val TERMUX_PACKAGE = "com.termux"
  const val RUN_COMMAND_SERVICE = "com.termux.app.RunCommandService"
  const val ACTION_RUN_COMMAND = "com.termux.RUN_COMMAND"
  const val PERMISSION_RUN_COMMAND = "com.termux.permission.RUN_COMMAND"

  const val EXTRA_COMMAND_PATH = "com.termux.RUN_COMMAND_PATH"
  const val EXTRA_ARGUMENTS = "com.termux.RUN_COMMAND_ARGUMENTS"
  const val EXTRA_WORKDIR = "com.termux.RUN_COMMAND_WORKDIR"
  const val EXTRA_BACKGROUND = "com.termux.RUN_COMMAND_BACKGROUND"
  const val EXTRA_SESSION_ACTION = "com.termux.RUN_COMMAND_SESSION_ACTION"
  const val EXTRA_PENDING_INTENT = "com.termux.RUN_COMMAND_PENDING_INTENT"

  const val EXTRA_RESULT_BUNDLE = "result"
  const val EXTRA_RESULT_STDOUT = "stdout"
  const val EXTRA_RESULT_STDERR = "stderr"
  const val EXTRA_RESULT_EXIT_CODE = "exitCode"
  const val EXTRA_RESULT_ERR = "err"
  const val EXTRA_RESULT_ERRMSG = "errmsg"

  fun getStatus(context: Context): TermuxStatus {
    val versionName = readInstalledVersion(context.packageManager)
    val installed = versionName != null
    val granted = ContextCompat.checkSelfPermission(
      context,
      PERMISSION_RUN_COMMAND,
    ) == PackageManager.PERMISSION_GRANTED
    return TermuxStatus(
      installed = installed,
      hasRunCommandPermission = installed && granted,
      termuxVersionName = versionName,
    )
  }

  fun buildRunCommandIntent(
    request: TermuxRunCommandRequest,
    pendingIntent: PendingIntent? = null,
  ): Intent = Intent().apply {
    component = ComponentName(TERMUX_PACKAGE, RUN_COMMAND_SERVICE)
    action = ACTION_RUN_COMMAND
    putExtra(EXTRA_COMMAND_PATH, request.commandPath)
    if (request.arguments.isNotEmpty()) {
      putExtra(EXTRA_ARGUMENTS, request.arguments.toTypedArray())
    }
    if (!request.workdir.isNullOrBlank()) {
      putExtra(EXTRA_WORKDIR, request.workdir)
    }
    putExtra(EXTRA_BACKGROUND, request.background)
    if (!request.sessionAction.isNullOrBlank()) {
      putExtra(EXTRA_SESSION_ACTION, request.sessionAction)
    }
    if (pendingIntent != null) {
      putExtra(EXTRA_PENDING_INTENT, pendingIntent)
    }
  }

  fun startService(context: Context, intent: Intent) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      context.startForegroundService(intent)
    } else {
      context.startService(intent)
    }
  }

  fun parseResultIntent(intent: Intent?): TermuxRunCommandResult {
    val resultBundle: Bundle = intent?.getBundleExtra(EXTRA_RESULT_BUNDLE)
      ?: return TermuxRunCommandResult(dispatched = true)

    val exitCode = if (resultBundle.containsKey(EXTRA_RESULT_EXIT_CODE)) {
      resultBundle.getInt(EXTRA_RESULT_EXIT_CODE)
    } else {
      null
    }
    val errCode = if (resultBundle.containsKey(EXTRA_RESULT_ERR)) {
      resultBundle.getInt(EXTRA_RESULT_ERR)
    } else {
      null
    }

    return TermuxRunCommandResult(
      dispatched = true,
      exitCode = exitCode,
      stdout = resultBundle.getString(EXTRA_RESULT_STDOUT).orEmpty(),
      stderr = resultBundle.getString(EXTRA_RESULT_STDERR).orEmpty(),
      errCode = errCode,
      errMsg = resultBundle.getString(EXTRA_RESULT_ERRMSG),
    )
  }

  private fun readInstalledVersion(packageManager: PackageManager): String? =
    try {
      val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        packageManager.getPackageInfo(TERMUX_PACKAGE, PackageManager.PackageInfoFlags.of(0))
      } else {
        @Suppress("DEPRECATION")
        packageManager.getPackageInfo(TERMUX_PACKAGE, 0)
      }
      info.versionName ?: ""
    } catch (_: PackageManager.NameNotFoundException) {
      null
    }
}
