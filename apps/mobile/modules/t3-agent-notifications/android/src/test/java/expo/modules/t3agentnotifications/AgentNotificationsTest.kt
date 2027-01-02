package expo.modules.t3agentnotifications

import android.app.Activity
import android.app.AlarmManager
import android.app.Application
import android.app.NotificationChannel
import android.app.Notification
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleRegistry
import androidx.lifecycle.ProcessLifecycleOwner
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

abstract class AgentNotificationsFixture {
  protected lateinit var context: Application
  protected lateinit var manager: NotificationManager
  protected lateinit var lifecycle: LifecycleRegistry

  @Before
  fun setUp() {
    context = RuntimeEnvironment.getApplication()
    manager = context.getSystemService(NotificationManager::class.java)
    shadowOf(manager).setNotificationsEnabled(true)
    lifecycle = ProcessLifecycleOwner.get().lifecycle as LifecycleRegistry
    lifecycle.currentState = Lifecycle.State.CREATED

    val launcher = ComponentName(context, Activity::class.java)
    shadowOf(context.packageManager).addActivityIfNotPresent(launcher)
    shadowOf(context.packageManager).addIntentFilterForActivity(
      launcher,
      IntentFilter(Intent.ACTION_MAIN).apply {
        addCategory(Intent.CATEGORY_LAUNCHER)
      }
    )
    AgentNotifications.clear(context)
    AgentNotifications.configure(context, "device", "user", "t3code-dev", true)
    AgentNotifications.setThreadOnScreen("/threads/environment/thread")
  }

  protected fun update(alertId: String, active: Boolean) = mapOf(
    "device_id" to "device",
    "user_hash" to "60a4ea94a99303630c40fff23f4de5c06a8f978289a3889f31edfac3b89f85d7",
    "updated_at" to System.currentTimeMillis().toString(),
    "active" to active.toString(),
    "activity_title" to "1 active agent",
    "activity_body" to "Test thread · Working",
    "activity_path" to "/threads/environment/thread",
    "alert_id" to alertId,
    "alert_group" to "environment/thread",
    "alert_title" to "Test thread",
    "alert_body" to "Done: Test project",
    "alert_path" to "/threads/environment/thread",
  )
}

private val ZH_LABELS = """
  {
    "channel.alerts": "智能体提醒",
    "channel.activity": "进行中的智能体活动",
    "channel.updates": "智能体更新",
    "channel.updatesDescription": "当智能体需要你回复、审批或已完成任务时通知你。",
    "status.Connecting": "正在连接",
    "status.Working": "工作中",
    "status.Approval": "待审批",
    "status.Input": "待回复",
    "status.Waiting": "等待中",
    "status.Done": "完成",
    "status.Failed": "失败",
    "action.open": "打开",
    "action.approve": "查看审批",
    "action.answer": "回复",
    "action.dismiss": "忽略",
    "chip.active": "活跃",
    "chip.review": "待审查",
    "chip.failed": "失败",
    "chip.done": "完成",
    "chip.working": "工作中",
    "chip.approval": "待审批",
    "chip.input": "待回复",
    "chip.waiting": "等待中",
    "summary.agentActivity": "智能体活动",
    "summary.needsYou": "1 项待处理",
    "summary.needYou": "{count} 项待处理",
    "summary.failed": "{count} 个失败",
    "summary.working": "{count} 个智能体正在工作",
    "summary.finishedFailed": "已结束，{count} 个失败",
    "summary.allFinished": "全部完成",
    "summary.active": "{count} 个活跃",
    "summary.threads": "{count} 个会话",
    "summary.live": "{count} 个进行中",
    "summary.activeAgent": "1 个活跃智能体",
    "summary.activeAgents": "{count} 个活跃智能体",
    "summary.needsAttention": "1 个需要关注",
    "summary.needAttention": "{count} 个需要关注",
    "summary.agentsFinished": "{count} 个智能体已完成",
    "summary.agentsNeedAttention": "{count} 个智能体需要关注",
    "summary.workFailed": "智能体工作失败",
    "summary.workCompleted": "智能体工作已完成"
  }
""".trimIndent()

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [24, 26, 33, 36], manifest = Config.NONE)
class AgentNotificationsTest : AgentNotificationsFixture() {
  @Test
  fun alertHistoryEvictsOnlyTheOldestEntryAfterCapacity() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    for (id in 0..64) AgentNotifications.receive(context, update("alert-$id", false))
    lifecycle.currentState = Lifecycle.State.CREATED
    for (id in 1..64) AgentNotifications.receive(context, update("alert-$id", false))
    assertTrue(manager.activeNotifications.isEmpty())
    AgentNotifications.receive(context, update("alert-0", false))
    assertTrue(manager.activeNotifications.single().tag.startsWith("t3-agent-alert"))
  }

  @Test
  fun alertsStackByThreadGroup() {
    AgentNotifications.receive(context, update("grouped", false))
    assertEquals("environment/thread", manager.activeNotifications.single().notification.group)
  }

  @Test
  fun missingLauncherDoesNotDiscardTheAlert() {
    shadowOf(context.packageManager).removeActivity(ComponentName(context, Activity::class.java))
    AgentNotifications.receive(context, update("no-launcher", false))
    assertEquals(
      "Test thread",
      manager.activeNotifications.single().notification.extras.getString(Notification.EXTRA_TITLE)
    )
  }

  @Test
  fun foregroundAlertsForThreadsThatAreNotOnScreen() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.setThreadOnScreen("/threads/environment/other")
    AgentNotifications.receive(context, update("elsewhere", false))
    assertTrue(manager.activeNotifications.single().tag.startsWith("t3-agent-alert"))
  }

  @Test
  fun foregroundSuppressesAlertsWhileOngoingActivityStillUpdatesAndClears() {
    lifecycle.currentState = Lifecycle.State.RESUMED

    AgentNotifications.receive(context, update("attention", true))

    val ongoing = manager.activeNotifications.single()
    assertEquals("t3-agent-activity", ongoing.tag)
    assertEquals("1 active agent", ongoing.notification.extras.getString(Notification.EXTRA_TITLE))
    assertTrue(ongoing.notification.flags and Notification.FLAG_ONGOING_EVENT != 0)

    AgentNotifications.receive(context, update("completion", false))

    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun retryOfForegroundSuppressedAlertDoesNotAppearAfterBackgrounding() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val suppressed = update("foreground-completion", false)
    AgentNotifications.receive(context, suppressed)
    lifecycle.currentState = Lifecycle.State.CREATED

    AgentNotifications.receive(context, suppressed)

    assertTrue(manager.activeNotifications.isEmpty())

    AgentNotifications.receive(context, update("later-background-completion", false))

    assertTrue(manager.activeNotifications.single().tag.startsWith("t3-agent-alert"))
  }

  @Test
  fun returningToForegroundSuppressesNewAlertsWithoutRemovingPreviousOnes() {
    AgentNotifications.receive(context, update("background-completion", false))
    lifecycle.currentState = Lifecycle.State.RESUMED

    AgentNotifications.receive(
      context,
      update("foreground-completion", false) + ("alert_body" to "Suppressed in foreground")
    )

    val alert = manager.activeNotifications.single().notification
    val text = alert.extras.getCharSequence(Notification.EXTRA_TEXT).toString()
    assertEquals("Done: Test project", text)
  }

  @Test
  fun repeatedThreadAlertsReplaceOneNotificationAndClear() {
    val earlier = (System.currentTimeMillis() - 1000).toString()
    val late = mapOf("alert_body" to "Late", "updated_at" to earlier)
    AgentNotifications.receive(context, update("first", false))
    AgentNotifications.receive(context, update("second", false) + ("alert_body" to "Failed"))
    AgentNotifications.receive(context, update("late", false) + late)

    val alert = manager.activeNotifications.single()
    val text = alert.notification.extras.getCharSequence(Notification.EXTRA_TEXT).toString()
    assertEquals("Failed", text)
    manager.cancel(alert.tag, alert.id)
    AgentNotifications.receive(context, update("late-after-swipe", false) + late)
    assertTrue(manager.activeNotifications.isEmpty())

    AgentNotifications.clear(context)
    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun groupedAlertDisplaysEveryThreadAndRetriesStaySilent() {
    val titles = (1..5).map { "Thread $it " + "x".repeat(111) }.joinToString(", ")
    // The relay omits alert_group when one alert covers several threads.
    val grouped = update("group-completion", false) - "alert_group" + mapOf(
      "alert_title" to "5 agents finished",
      "alert_body" to titles,
      "alert_path" to "/",
    )

    AgentNotifications.receive(context, grouped)
    AgentNotifications.receive(
      context,
      grouped + ("alert_body" to "A retry must not replace this alert")
    )

    val alert = manager.activeNotifications.single()
    assertEquals("5 agents finished", alert.notification.extras.getString(Notification.EXTRA_TITLE))
    assertEquals(titles, alert.notification.extras.getString(Notification.EXTRA_BIG_TEXT))
    assertEquals("t3code-dev://", shadowOf(alert.notification.contentIntent).savedIntent.dataString)
  }

  @Test
  fun foregroundGroupForOtherThreadsAlertsOnceAcrossBackgroundRetry() {
    val grouped = update("group-attention", true) - "alert_group" + mapOf(
      "alert_title" to "2 agents need attention",
      "alert_body" to "First thread, Second thread",
      "alert_path" to "/",
    )
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.receive(context, grouped)
    assertEquals(1, manager.activeNotifications.count { it.tag.startsWith("t3-agent-alert") })
    lifecycle.currentState = Lifecycle.State.CREATED
    AgentNotifications.receive(context, grouped)

    assertEquals(2, manager.activeNotifications.size)
    assertEquals(1, manager.activeNotifications.count { it.tag == "t3-agent-activity" })
    assertEquals(1, manager.activeNotifications.count { it.tag.startsWith("t3-agent-alert") })
  }

  @Test
  fun reopeningSameAccountPreservesCardsDeduplicationAndDismissal() {
    val message = update("attention", true)
    AgentNotifications.receive(context, message)
    AgentNotifications.configure(context, "device", "user", "t3code-dev", true)
    assertEquals(2, manager.activeNotifications.size)
    AgentNotifications.dismiss(context)
    AgentNotifications.configure(context, "device", "user", "t3code-dev", true)
    AgentNotifications.receive(context, message)
    assertTrue(manager.activeNotifications.single().tag.startsWith("t3-agent-alert"))
  }

  @Test
  fun changingAccountOrDeviceClearsOldCardsAndRejectsOldPushes() {
    AgentNotifications.receive(context, update("attention", true))
    AgentNotifications.configure(context, "device", "different-user", "t3code-dev", true)
    AgentNotifications.receive(context, update("attention", true))
    assertTrue(manager.activeNotifications.isEmpty())
    AgentNotifications.configure(context, "different-device", "user", "t3code-dev", true)
    AgentNotifications.receive(context, update("attention", true))
    assertTrue(manager.activeNotifications.isEmpty())
    AgentNotifications.clear(context)
    AgentNotifications.receive(context, update("attention", true))
    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun expandedActivityShowsFiveRowsAndUsesThePriorityThreadRoute() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val lines =
      listOf(
        "Approval: First · Project",
        "Input: Second · Project",
        "Failed: Third · Project",
        "Working: Fourth · Project",
        "Done: Fifth · Project"
      )
    AgentNotifications.receive(
      context,
      update("attention", true) +
        lines.mapIndexed { index, line -> "activity_line_$index" to line }.toMap()
    )
    val card = manager.activeNotifications.single().notification
    assertEquals(lines.joinToString("\n"), card.extras.getString(Notification.EXTRA_BIG_TEXT))
    assertEquals(
      "t3code-dev://threads/environment/thread",
      shadowOf(card.contentIntent).savedIntent.dataString
    )
  }

  @Test
  fun quietWorkUsesAbsoluteRelayLifetimeInsteadOfTenMinuteRemoval() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val expiresAt = System.currentTimeMillis() + 2 * 60 * 60 * 1000L
    AgentNotifications.receive(
      context,
      update("work", true) + ("activity_expires_at" to expiresAt.toString())
    )
    val card = manager.activeNotifications.single().notification
    assertTimeout(card, 119 * 60 * 1000L..120 * 60 * 1000L)
  }

  @Test
  fun finishedCardIsRetainedSilentlyAndExpiresAtTheOriginalDeadline() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val expiresAt = System.currentTimeMillis() + 15 * 60 * 1000L
    val finished = update("finished", false) + mapOf(
      "activity_title" to "Agent work failed",
      "activity_body" to "Failed: Test thread · Project",
      "activity_expires_at" to expiresAt.toString(),
    )
    AgentNotifications.receive(context, finished)
    val card = manager.activeNotifications.single().notification
    assertEquals("Agent work failed", card.extras.getString(Notification.EXTRA_TITLE))
    assertEquals(Build.VERSION.SDK_INT >= 36, card.flags and Notification.FLAG_ONGOING_EVENT != 0)
    assertTimeout(card, 1..15 * 60 * 1000L)
    AgentNotifications.receive(
      context,
      finished + ("activity_expires_at" to (System.currentTimeMillis() - 1).toString())
    )
    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun dismissalIncludesFinishedReplaysAndANewRunRearmsTheCard() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.receive(context, update("work", true))
    AgentNotifications.dismiss(context)
    val finished =
      update("finished", false) +
        ("activity_expires_at" to (System.currentTimeMillis() + 900000).toString())
    AgentNotifications.receive(context, finished)
    AgentNotifications.receive(context, finished)
    assertTrue(manager.activeNotifications.isEmpty())
    AgentNotifications.receive(context, update("new-work", true))
    assertEquals("t3-agent-activity", manager.activeNotifications.single().tag)
    AgentNotifications.configure(context, "device", "user", "t3code-dev", false)
    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun severalThreadsListEveryRowWithItsStatusAndActionsFollowThePriorityThread() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val title = "A long thread title that should wrap rather than disappear"
    val data = update("attention", true) + mapOf(
      "activity_line_0" to "Approval	$title	Project",
      "activity_line_1" to "Working	Another thread	Other project",
      "activity_phase" to "waiting_for_approval",
      "activity_active_count" to "8",
      "activity_attention_count" to "1",
    )
    AgentNotifications.receive(context, data)
    val card = manager.activeNotifications.single().notification
    assertEquals("1 needs you", card.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
    assertEquals("8 active", card.extras.getString(Notification.EXTRA_SUB_TEXT))
    assertEquals(
      "Approval $title · Project\nWorking Another thread · Other project",
      card.extras.getCharSequence(Notification.EXTRA_BIG_TEXT).toString()
    )
    assertEquals(
      "Approval $title · Project",
      card.extras.getCharSequence(Notification.EXTRA_TEXT).toString()
    )
    assertEquals(listOf("Approve", "Dismiss"), card.actions.map { it.title.toString() })
    assertEquals(
      "t3code-dev://threads/environment/thread",
      shadowOf(card.actions[0].actionIntent).savedIntent.dataString
    )
    assertEquals("Approve", card.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT))

    AgentNotifications.receive(
      context,
      data + mapOf(
        "activity_phase" to "waiting_for_input",
        "activity_attention_count" to "2",
        "activity_path" to "/threads/another-environment/another-thread",
      )
    )
    val next = manager.activeNotifications.single().notification
    assertEquals("2 need you", next.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
    assertEquals("Answer", next.actions[0].title.toString())
    assertEquals(
      "t3code-dev://threads/another-environment/another-thread",
      shadowOf(next.actions[0].actionIntent).savedIntent.dataString
    )
    assertEquals("Answer", next.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT))
  }

  @Test
  fun waitingCardsIgnoreMutableThreadTimestampsEvenAfterRename() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val now = System.currentTimeMillis()
    for (phase in listOf("waiting_for_approval", "waiting_for_input")) {
      val status = if (phase == "waiting_for_approval") "Approval" else "Input"
      for ((title, updatedAt) in listOf("Original" to now - 1200000L, "Renamed" to now)) {
        AgentNotifications.receive(
          context,
          update("waiting", true) + mapOf(
            "activity_line_0" to "$status\t$title\tProject",
            "activity_phase" to phase,
            "activity_since" to updatedAt.toString()
          )
        )
        val card = manager.activeNotifications.single().notification
        assertEquals(title, card.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
        assertFalse(card.extras.getBoolean(Notification.EXTRA_SHOW_WHEN))
        assertFalse(card.extras.getBoolean(Notification.EXTRA_SHOW_CHRONOMETER))
      }
    }
  }

  @Test
  fun aSingleThreadUsesItsTitleAndNeverShowsAProgressBar() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val data = update("work", true) + mapOf(
      "activity_line_0" to "Working	Update dashboard	Project",
      "activity_phase" to "running",
    )
    AgentNotifications.receive(context, data)
    val working = manager.activeNotifications.single().notification
    assertEquals(
      "Update dashboard",
      working.extras.getCharSequence(Notification.EXTRA_TITLE).toString()
    )
    assertEquals(
      "Working Project",
      working.extras.getCharSequence(Notification.EXTRA_BIG_TEXT).toString()
    )
    assertEquals(null, working.extras.getString(Notification.EXTRA_SUB_TEXT))
    assertEquals("Working", working.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT))
    assertFalse(working.extras.getBoolean(Notification.EXTRA_SHOW_CHRONOMETER))
    for (phase in listOf(
      "waiting_for_approval",
      "waiting_for_input",
      "stale",
      "failed",
      "completed"
    )) {
      val active = phase != "failed" && phase != "completed"
      AgentNotifications.receive(
        context,
        data + mapOf(
          "activity_phase" to phase,
          "active" to active.toString(),
          "activity_expires_at" to (System.currentTimeMillis() + 900000).toString(),
        )
      )
      val card = manager.activeNotifications.single().notification
      assertEquals(
        "android.app.Notification\$BigTextStyle",
        card.extras.getString(Notification.EXTRA_TEMPLATE)
      )
      assertEquals(
        active || Build.VERSION.SDK_INT >= 36,
        NotificationCompat.isRequestPromotedOngoing(card)
      )
      if (!active) {
        assertEquals(
          if (Build.VERSION.SDK_INT < 36) {
            null
          } else if (phase == "failed") {
            "Failed"
          } else {
            "Done"
          },
          card.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT)
        )
        assertEquals(if (Build.VERSION.SDK_INT >= 36) 1 else 0, card.actions?.size ?: 0)
      }
    }
  }

  @Test
  fun olderRelayRowsStillSelectTheNativeStateAndAction() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.receive(
      context,
      update("input", true) + mapOf(
        "activity_line_0" to "Input	Choose an icon	Project",
      )
    )
    val card = manager.activeNotifications.single().notification
    assertEquals("Choose an icon", card.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
    assertEquals("Answer", card.actions.first().title.toString())
    assertEquals(2, card.actions.size)
    assertFalse(card.extras.getBoolean(Notification.EXTRA_SHOW_CHRONOMETER))
  }

  @Test
  fun multipleAgentsUseTheChipCountAndFinishedThreadsRemainInTheSummary() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    val data = update("multiple", true) + mapOf(
      "activity_line_0" to "Working	Build feature	Project",
      "activity_line_1" to "Done	Write tests	Project",
      "activity_phase" to "running",
      "activity_active_count" to "2",
    )
    AgentNotifications.receive(context, data)
    val card = manager.activeNotifications.single().notification
    assertEquals("2 live", card.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT))
    assertEquals("2 working", card.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
    assertEquals("Project · 2 active", card.extras.getString(Notification.EXTRA_SUB_TEXT))
    assertEquals(
      "Working Build feature\nDone Write tests",
      card.extras.getCharSequence(Notification.EXTRA_BIG_TEXT).toString()
    )
    AgentNotifications.receive(context, data + ("activity_active_count" to "15"))
    assertEquals(
      "9+ live",
      manager.activeNotifications.single().notification.extras
        .getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT)
    )
    AgentNotifications.receive(
      context,
      data + mapOf(
        "activity_line_0" to "Failed	Build feature	Project",
        "activity_phase" to "failed",
        "activity_active_count" to "0",
        "active" to "false",
        "activity_expires_at" to (System.currentTimeMillis() + 900000).toString(),
      )
    )
    val finished = manager.activeNotifications.single().notification
    assertEquals(
      "Finished, 1 failed",
      finished.extras.getCharSequence(Notification.EXTRA_TITLE).toString()
    )
    assertEquals("Project · 2 threads", finished.extras.getString(Notification.EXTRA_SUB_TEXT))
  }

  private fun assertTimeout(card: Notification, expected: LongRange) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      assertTrue(card.timeoutAfter in expected)
      assertTrue(
        shadowOf(context.getSystemService(AlarmManager::class.java)).scheduledAlarms.isEmpty()
      )
    } else {
      val alarm = shadowOf(
        context.getSystemService(AlarmManager::class.java)
      ).scheduledAlarms.single()
      assertTrue(alarm.triggerAtTime - System.currentTimeMillis() in expected)
      assertEquals(AlarmManager.RTC_WAKEUP, alarm.type)
    }
  }

  @Test
  @Config(sdk = [24, 25])
  fun legacyExpiryRemovesOnlyTheCardAndCannotRemoveANewerRun() {
    val alarms = shadowOf(context.getSystemService(AlarmManager::class.java))
    val expiresAt = System.currentTimeMillis() + 900000
    AgentNotifications.receive(
      context,
      update("done", false) + ("activity_expires_at" to expiresAt.toString())
    )
    val oldExpiry = alarms.scheduledAlarms.single().operation!!
    AgentNotifications.receive(context, update("next-run", true))
    assertEquals(1, alarms.scheduledAlarms.size)
    val receiver = AgentActivityExpiryReceiver()
    receiver.onReceive(context, shadowOf(oldExpiry).savedIntent)
    AgentNotifications.expire(context, expiresAt + 60_000)
    assertEquals(1, manager.activeNotifications.count { it.tag == "t3-agent-activity" })
    AgentNotifications.expire(context, expiresAt + 2 * 60 * 60 * 1000L)
    assertEquals(1, manager.activeNotifications.count { it.tag.startsWith("t3-agent-alert") })
    assertTrue(manager.activeNotifications.none { it.tag == "t3-agent-activity" })
    assertTrue(alarms.scheduledAlarms.isEmpty())
  }

  @Test
  @Config(sdk = [24, 25])
  fun legacyExpiryIsCancelledOnDismissDisableAndSignOut() {
    val alarms = shadowOf(context.getSystemService(AlarmManager::class.java))
    AgentNotifications.receive(context, update("work", true))
    AgentNotifications.dismiss(context)
    assertTrue(alarms.scheduledAlarms.isEmpty())
    AgentNotifications.configure(context, "device", "user", "t3code-dev", false)
    AgentNotifications.configure(context, "device", "user", "t3code-dev", true)
    AgentNotifications.receive(context, update("work", true))
    assertEquals(1, alarms.scheduledAlarms.size)
    AgentNotifications.configure(context, "device", "user", "t3code-dev", false)
    assertTrue(alarms.scheduledAlarms.isEmpty())
    AgentNotifications.configure(context, "device", "user", "t3code-dev", true)
    AgentNotifications.receive(context, update("work", true))
    AgentNotifications.clear(context)
    assertTrue(alarms.scheduledAlarms.isEmpty())
    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun alertsAndActivityUseVersionAppropriatePriorityAndPromotion() {
    AgentNotifications.receive(context, update("work", true))
    val alerts = manager.activeNotifications.filter { it.tag.startsWith("t3-agent-alert") }
    val alert = alerts.single().notification
    val card = manager.activeNotifications.single { it.tag == "t3-agent-activity" }.notification
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
      assertEquals(Notification.PRIORITY_HIGH, alert.priority)
      assertTrue(alert.defaults and Notification.DEFAULT_SOUND != 0)
      assertEquals(Notification.PRIORITY_LOW, card.priority)
      assertEquals(0, card.defaults)
    } else {
      assertEquals(
        NotificationManager.IMPORTANCE_HIGH,
        manager.getNotificationChannel(alert.channelId).importance
      )
      assertEquals(
        NotificationManager.IMPORTANCE_LOW,
        manager.getNotificationChannel(card.channelId).importance
      )
    }
    assertTrue(NotificationCompat.isRequestPromotedOngoing(card))
    assertFalse(NotificationCompat.isRequestPromotedOngoing(alert))
    // Robolectric's API 36 image predates the shipped Live Update rules;
    // its hasPromotableCharacteristics() incorrectly requires colorization.
    assertFalse(card.extras.getBoolean(NotificationCompat.EXTRA_COLORIZED))
    assertTrue(card.flags and Notification.FLAG_ONGOING_EVENT != 0)
    assertEquals(Notification.VISIBILITY_PRIVATE, card.visibility)
  }

  @Test
  fun liveUpdateChipChangesWithActivityAndShowsDoneOnCompletion() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.receive(context, update("work", true))
    assertEquals(
      "Active",
      manager.activeNotifications.single().notification.extras
        .getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT)
    )
    AgentNotifications.receive(context, update("input", true) + ("activity_chip" to "Review"))
    val activeCard = manager.activeNotifications.single().notification
    assertEquals(
      "Review",
      activeCard.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT)
    )
    assertTrue(NotificationCompat.isRequestPromotedOngoing(activeCard))

    AgentNotifications.receive(
      context,
      update("done", false) + mapOf(
        "activity_chip" to "Review",
        "activity_expires_at" to (System.currentTimeMillis() + 900000).toString()
      )
    )
    val finishedCard = manager.activeNotifications.single().notification
    val promoted = Build.VERSION.SDK_INT >= 36
    assertEquals(
      if (promoted) "Done" else null,
      finishedCard.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT)
    )
    assertEquals(promoted, NotificationCompat.isRequestPromotedOngoing(finishedCard))
    assertEquals(promoted, finishedCard.flags and Notification.FLAG_ONGOING_EVENT != 0)
  }

  @Test
  fun blankTitleCannotMakeAnActivityIneligibleForPromotion() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.receive(context, update("work", true) + ("activity_title" to "  "))
    assertEquals(
      "Agent activity",
      manager.activeNotifications.single().notification.extras.getString(Notification.EXTRA_TITLE)
    )
  }

  @Test
  fun expiredMalformedAndFutureMessagesCannotDisplayOrPoisonLaterUpdates() {
    val invalid = update("invalid", true)
    AgentNotifications.receive(context, invalid - "updated_at")
    AgentNotifications.receive(context, invalid + ("updated_at" to "invalid"))
    AgentNotifications.receive(
      context,
      invalid + ("updated_at" to (System.currentTimeMillis() - 600001).toString())
    )
    AgentNotifications.receive(
      context,
      invalid + ("updated_at" to (System.currentTimeMillis() + 3600000).toString())
    )
    assertTrue(manager.activeNotifications.isEmpty())
    AgentNotifications.receive(context, update("valid", true))
    assertEquals(2, manager.activeNotifications.size)
  }

  @Test
  fun deniedPermissionDoesNotConsumeAnAlertBeforeTheUserAllowsNotifications() {
    shadowOf(manager).setNotificationsEnabled(false)
    val message = update("attention", true)
    AgentNotifications.receive(context, message)
    assertTrue(manager.activeNotifications.isEmpty())
    shadowOf(manager).setNotificationsEnabled(true)
    AgentNotifications.receive(context, message)
    assertEquals(2, manager.activeNotifications.size)
  }

  @Test
  fun legacyLinesLocalizeEachStatusWithoutChangingTitles() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.configure(context, "device", "user", "t3code-dev", true, ZH_LABELS)
    AgentNotifications.receive(
      context,
      update("legacy", true) + mapOf(
        "activity_line_0" to "Approval: First · Project",
        "activity_line_1" to "Input: Working · Project",
      ),
    )
    val card = manager.activeNotifications.single().notification
    assertEquals(
      "待审批：First · Project\n待回复：Working · Project",
      card.extras.getCharSequence(Notification.EXTRA_BIG_TEXT).toString(),
    )
  }

  @Test
  fun chineseLabelsLocalizeActivityCopySummariesChannelsAndActions() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.configure(context, "device", "user", "t3code-dev", true, ZH_LABELS)

    AgentNotifications.receive(
      context,
      update("work", true) + mapOf(
        "activity_line_0" to "Working\t更新仪表盘\t星辰项目",
        "activity_phase" to "running",
      ),
    )
    val working = manager.activeNotifications.single().notification
    if (Build.VERSION.SDK_INT >= 26) {
      assertEquals(
        "智能体提醒",
        manager.getNotificationChannel("agent-alerts").name.toString(),
      )
      assertEquals(
        "进行中的智能体活动",
        manager.getNotificationChannel("agent-activity").name.toString(),
      )
    }
    assertEquals("更新仪表盘", working.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
    assertEquals(
      "工作中 星辰项目",
      working.extras.getCharSequence(Notification.EXTRA_BIG_TEXT).toString(),
    )
    assertEquals("工作中", working.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT))
    assertEquals(listOf("打开", "忽略"), working.actions.map { it.title.toString() })

    AgentNotifications.receive(
      context,
      update("attention", true) + mapOf(
        "activity_line_0" to "Approval\t标题甲\t项目甲",
        "activity_line_1" to "Working\t标题乙\t项目乙",
        "activity_phase" to "waiting_for_approval",
        "activity_active_count" to "8",
        "activity_attention_count" to "1",
      ),
    )
    val approval = manager.activeNotifications.single { it.tag == "t3-agent-activity" }.notification
    assertEquals("1 项待处理", approval.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
    assertEquals("8 个活跃", approval.extras.getString(Notification.EXTRA_SUB_TEXT))
    assertEquals(
      "待审批 标题甲 · 项目甲\n工作中 标题乙 · 项目乙",
      approval.extras.getCharSequence(Notification.EXTRA_BIG_TEXT).toString(),
    )
    assertEquals(listOf("查看审批", "忽略"), approval.actions.map { it.title.toString() })
    assertEquals("待审批", approval.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT))

    AgentNotifications.receive(
      context,
      update("input", true) + mapOf(
        "activity_line_0" to "Input\t标题甲\t项目甲",
        "activity_line_1" to "Input\t标题乙\t项目乙",
        "activity_phase" to "waiting_for_input",
        "activity_active_count" to "8",
        "activity_attention_count" to "2",
      ),
    )
    val input = manager.activeNotifications.single { it.tag == "t3-agent-activity" }.notification
    assertEquals("2 项待处理", input.extras.getCharSequence(Notification.EXTRA_TITLE).toString())
    assertEquals(listOf("回复", "忽略"), input.actions.map { it.title.toString() })
    assertEquals("待回复", input.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT))
  }

  @Test
  fun chineseLabelsLocalizeRelayAlertsAndFallbackTitlesWithoutRewritingUserText() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.configure(context, "device", "user", "t3code-dev", true, ZH_LABELS)

    AgentNotifications.receive(
      context,
      update("single-alert", false) + mapOf(
        "alert_path" to "/threads/other/other",
        "alert_title" to "用户标题",
        "alert_body" to "Done: 星辰项目",
      ),
    )
    val singleAlert = manager.activeNotifications.single {
      it.tag.startsWith("t3-agent-alert-thread:")
    }.notification
    assertEquals("用户标题", singleAlert.extras.getString(Notification.EXTRA_TITLE))
    assertEquals("完成：星辰项目", singleAlert.extras.getCharSequence(Notification.EXTRA_TEXT).toString())

    val grouped = update("group-alert", false) - "alert_group" + mapOf(
      "alert_path" to "/",
      "alert_title" to "5 agents finished",
      "alert_body" to "标题一, 标题二",
    )
    AgentNotifications.receive(context, grouped)
    val groupAlert = manager.activeNotifications.single { it.tag == "t3-agent-alert" }.notification
    assertEquals("5 个智能体已完成", groupAlert.extras.getString(Notification.EXTRA_TITLE))
    assertEquals("标题一, 标题二", groupAlert.extras.getCharSequence(Notification.EXTRA_TEXT).toString())

    AgentNotifications.receive(
      context,
      update("user-template-title", false) + mapOf(
        "alert_path" to "/threads/other/other",
        "alert_title" to "5 agents finished",
        "alert_body" to "Failed: Done: 项目名",
      ),
    )
    val templateTitleAlert = manager.activeNotifications.single {
      it.tag.startsWith("t3-agent-alert-thread:")
    }.notification
    assertEquals("5 agents finished", templateTitleAlert.extras.getString(Notification.EXTRA_TITLE))
    assertEquals(
      "失败：Done: 项目名",
      templateTitleAlert.extras.getCharSequence(Notification.EXTRA_TEXT).toString(),
    )

    AgentNotifications.receive(
      context,
      update("fallback", true) + mapOf(
        "activity_title" to "2 active agents · 1 needs attention",
        "activity_body" to "Working: 线程甲 · 项目甲",
      ),
    )
    val fallback = manager.activeNotifications.single { it.tag == "t3-agent-activity" }.notification
    assertEquals(
      "2 个活跃智能体 · 1 个需要关注",
      fallback.extras.getString(Notification.EXTRA_TITLE),
    )
    assertEquals(
      "工作中：线程甲 · 项目甲",
      fallback.extras.getCharSequence(Notification.EXTRA_TEXT).toString(),
    )

    AgentNotifications.receive(
      context,
      update("failed", true) + mapOf(
        "activity_title" to "Agent work failed",
        "activity_body" to "Failed: 线程甲 · 项目甲",
      ),
    )
    val failed = manager.activeNotifications.single { it.tag == "t3-agent-activity" }.notification
    assertEquals("智能体工作失败", failed.extras.getString(Notification.EXTRA_TITLE))
    assertEquals(
      "失败：线程甲 · 项目甲",
      failed.extras.getCharSequence(Notification.EXTRA_TEXT).toString(),
    )

    AgentNotifications.receive(context, update("blank", true) + mapOf("activity_title" to "  "))
    assertEquals(
      "智能体活动",
      manager.activeNotifications.single { it.tag == "t3-agent-activity" }
        .notification.extras.getString(Notification.EXTRA_TITLE),
    )
  }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [26, 33, 36], manifest = Config.NONE)
class AgentNotificationChannelsTest {
  @Test
  fun mutedAlertChannelKeepsTheSameActivityThroughCompletionUntilDismissedOrExpired() {
    val context = RuntimeEnvironment.getApplication()
    val manager = context.getSystemService(NotificationManager::class.java)
    shadowOf(manager).setNotificationsEnabled(true)
    AgentNotifications.clear(context)
    AgentNotifications.configure(context, "device", "user", "t3code-dev", true)
    val running = mapOf(
      "device_id" to "device",
      "user_hash" to "60a4ea94a99303630c40fff23f4de5c06a8f978289a3889f31edfac3b89f85d7",
      "updated_at" to System.currentTimeMillis().toString(),
      "active" to "true",
      "activity_title" to "Agent activity"
    )
    manager.createNotificationChannel(
      NotificationChannel("agent-alerts", "Agent alerts", NotificationManager.IMPORTANCE_NONE)
    )
    AgentNotifications.receive(context, running)
    val initialCard = manager.activeNotifications.single()
    assertEquals("t3-agent-activity", initialCard.tag)

    AgentNotifications.configure(context, "device", "user", "t3code-dev", true)
    AgentNotifications.receive(
      context,
      running + mapOf(
        "activity_phase" to "waiting_for_approval",
        "activity_attention_count" to "1"
      )
    )
    val card = manager.activeNotifications.single().notification
    assertEquals("Approve", card.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT))

    val finished = running + mapOf(
      "active" to "false",
      "activity_phase" to "completed",
      "activity_line_0" to "Done\tTest thread\tTest project",
      "activity_expires_at" to (System.currentTimeMillis() + 900000).toString()
    )
    AgentNotifications.receive(context, finished)
    AgentNotifications.receive(context, finished)
    val completedCard = manager.activeNotifications.single()
    assertEquals(initialCard.id, completedCard.id)
    assertEquals(initialCard.tag, completedCard.tag)
    assertEquals("agent-activity", completedCard.notification.channelId)
    assertEquals(
      "Test thread",
      completedCard.notification.extras.getString(Notification.EXTRA_TITLE)
    )
    assertEquals(
      "Done Test project",
      completedCard.notification.extras.getCharSequence(Notification.EXTRA_TEXT).toString()
    )
    val promoted = Build.VERSION.SDK_INT >= 36
    assertEquals(promoted, NotificationCompat.isRequestPromotedOngoing(completedCard.notification))
    assertEquals(
      promoted,
      completedCard.notification.flags and Notification.FLAG_ONGOING_EVENT != 0
    )
    assertEquals(
      if (promoted) "Done" else null,
      completedCard.notification.extras.getString(NotificationCompat.EXTRA_SHORT_CRITICAL_TEXT)
    )

    if (promoted) {
      val dismiss = completedCard.notification.actions.single()
      assertEquals("Dismiss", dismiss.title.toString())
      AgentActivityDismissReceiver().onReceive(context, shadowOf(dismiss.actionIntent).savedIntent)
    } else {
      AgentNotifications.dismiss(context)
    }
    AgentNotifications.receive(context, finished)
    assertTrue(manager.activeNotifications.isEmpty())

    AgentNotifications.receive(context, running)
    assertEquals("t3-agent-activity", manager.activeNotifications.single().tag)
    AgentNotifications.receive(
      context,
      finished + ("activity_expires_at" to (System.currentTimeMillis() - 1).toString())
    )
    assertTrue(manager.activeNotifications.isEmpty())
  }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [24, 26, 33, 36], manifest = Config.NONE)
class AgentNotificationsCompletionTest : AgentNotificationsFixture() {
  private fun finished(alertId: String, expiresAt: Long) = update(alertId, false) + mapOf(
    "activity_line_0" to "Done\tTest thread\tTest project",
    "activity_phase" to "completed",
    "activity_expires_at" to expiresAt.toString(),
  )

  @Test
  fun backgroundCompletionAlertsAndClearsOngoingActivity() {
    lifecycle.currentState = Lifecycle.State.RESUMED
    AgentNotifications.receive(context, update("running", true))
    lifecycle.currentState = Lifecycle.State.CREATED

    val expiresAt = System.currentTimeMillis() + 900000
    val completion = finished("completion", expiresAt)
    AgentNotifications.receive(context, completion)
    AgentNotifications.receive(context, completion)
    AgentNotifications.receive(context, completion.filterKeys { !it.startsWith("alert_") })

    val alert = manager.activeNotifications.single()
    assertTrue(alert.tag.startsWith("t3-agent-alert"))
    assertEquals("Test thread", alert.notification.extras.getString(Notification.EXTRA_TITLE))
    assertFalse(alert.notification.flags and Notification.FLAG_ONGOING_EVENT != 0)
    AgentNotifications.receive(context, update("next-run", true))
    assertEquals(1, manager.activeNotifications.count { it.tag == "t3-agent-activity" })

    // An alert for another thread, or a card that also lists another result, stays.
    AgentNotifications.receive(
      context,
      finished("other-thread", expiresAt + 60000) + ("alert_path" to "/threads/other/thread")
    )
    assertEquals(1, manager.activeNotifications.count { it.tag == "t3-agent-activity" })
    AgentNotifications.receive(
      context,
      finished("with-muted-result", expiresAt + 120000) +
        ("activity_line_1" to "Done\tMuted thread\tOther project")
    )
    assertEquals(1, manager.activeNotifications.count { it.tag == "t3-agent-activity" })
  }

  @Test
  @Config(sdk = [26, 33, 36])
  fun blockedAlertChannelKeepsTheFinishedCard() {
    manager.getNotificationChannel("agent-alerts").importance = NotificationManager.IMPORTANCE_NONE
    AgentNotifications.receive(
      context,
      finished("completion", System.currentTimeMillis() + 900000)
    )
    assertEquals(1, manager.activeNotifications.count { it.tag == "t3-agent-activity" })
  }

  @Test
  fun reorderedActivityDoesNotEraseNewerCardOrDropAnIndependentAlert() {
    val now = System.currentTimeMillis()
    AgentNotifications.receive(context, update("new", true) + ("updated_at" to now.toString()))
    AgentNotifications.receive(
      context,
      finished("older-alert", now + 900000) + ("updated_at" to (now - 1000).toString())
    )
    assertEquals(2, manager.activeNotifications.size)
    assertEquals(1, manager.activeNotifications.count { it.tag == "t3-agent-activity" })
    // A newer replay of a finish can show its card before the original alert lands.
    val finish = finished("finish", now + 960000)
    AgentNotifications.receive(
      context,
      finish.filterKeys { !it.startsWith("alert_") } + ("updated_at" to (now + 2000).toString())
    )
    assertEquals(1, manager.activeNotifications.count { it.tag == "t3-agent-activity" })
    AgentNotifications.receive(
      context,
      finish + mapOf("updated_at" to (now + 1000).toString(), "alert_body" to "Finished")
    )
    assertTrue(manager.activeNotifications.none { it.tag == "t3-agent-activity" })
    val alert = manager.activeNotifications.single().notification
    assertEquals("Finished", alert.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
    AgentNotifications.receive(
      context,
      finished("previous-run", now + 900000) + ("updated_at" to now.toString())
    )
    AgentNotifications.receive(
      context,
      finish.filterKeys { !it.startsWith("alert_") } + ("updated_at" to (now + 3000).toString())
    )
    assertTrue(manager.activeNotifications.none { it.tag == "t3-agent-activity" })
    shadowOf(manager).setNotificationsEnabled(false)
    AgentNotifications.receive(context, update("revoked-permission", true))
    assertEquals(1, manager.activeNotifications.size)
  }
}
