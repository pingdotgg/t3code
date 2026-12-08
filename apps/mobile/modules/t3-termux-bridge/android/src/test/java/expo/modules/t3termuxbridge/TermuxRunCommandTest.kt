package expo.modules.t3termuxbridge

import android.content.Intent
import android.os.Bundle
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class TermuxRunCommandTest {
  @Test
  fun buildsRunCommandIntentWithOfficialTermuxExtras() {
    val intent = TermuxRunCommand.buildRunCommandIntent(
      TermuxRunCommandRequest(
        commandPath = "/data/data/com.termux/files/usr/bin/bash",
        arguments = listOf("-lc", "echo hi"),
        workdir = "/data/data/com.termux/files/home",
        background = true,
      ),
    )

    assertEquals(TermuxRunCommand.ACTION_RUN_COMMAND, intent.action)
    assertEquals(TermuxRunCommand.TERMUX_PACKAGE, intent.component?.packageName)
    assertEquals(TermuxRunCommand.RUN_COMMAND_SERVICE, intent.component?.className)
    assertEquals(
      "/data/data/com.termux/files/usr/bin/bash",
      intent.getStringExtra(TermuxRunCommand.EXTRA_COMMAND_PATH),
    )
    assertArrayEquals(
      arrayOf("-lc", "echo hi"),
      intent.getStringArrayExtra(TermuxRunCommand.EXTRA_ARGUMENTS),
    )
    assertEquals(
      "/data/data/com.termux/files/home",
      intent.getStringExtra(TermuxRunCommand.EXTRA_WORKDIR),
    )
    assertTrue(intent.getBooleanExtra(TermuxRunCommand.EXTRA_BACKGROUND, false))
  }

  @Test
  fun parsesTermuxResultBundle() {
    val resultBundle = Bundle().apply {
      putInt(TermuxRunCommand.EXTRA_RESULT_EXIT_CODE, 0)
      putString(TermuxRunCommand.EXTRA_RESULT_STDOUT, "ready\n")
      putString(TermuxRunCommand.EXTRA_RESULT_STDERR, "")
      putInt(TermuxRunCommand.EXTRA_RESULT_ERR, 0)
    }
    val callbackIntent = Intent().putExtra(TermuxRunCommand.EXTRA_RESULT_BUNDLE, resultBundle)

    val parsed = TermuxRunCommand.parseResultIntent(callbackIntent)

    assertTrue(parsed.dispatched)
    assertFalse(parsed.timedOut)
    assertEquals(0, parsed.exitCode)
    assertEquals("ready\n", parsed.stdout)
    assertEquals("", parsed.stderr)
    assertEquals(0, parsed.errCode)
    assertNull(parsed.errMsg)
  }

  @Test
  fun reportsNotInstalledWhenTermuxPackageIsAbsent() {
    val context = RuntimeEnvironment.getApplication()
    val status = TermuxRunCommand.getStatus(context)

    assertFalse(status.installed)
    assertFalse(status.hasRunCommandPermission)
    assertNull(status.termuxVersionName)
  }

  @Test
  fun armsAndDisarmsServerLifecycleStopRequest() {
    val context = RuntimeEnvironment.getApplication()
    val armed = TermuxLifecycleService.arm(
      context,
      TermuxRunCommandRequest(
        commandPath = "/data/data/com.termux/files/usr/bin/bash",
        arguments = listOf("-c", "echo stop"),
        workdir = "/data/data/com.termux/files/home",
        background = true,
      ),
    )

    assertTrue(armed)
    assertTrue(TermuxLifecycleService.isArmed())

    TermuxLifecycleService.disarm(context)
    assertFalse(TermuxLifecycleService.isArmed())
  }
}
