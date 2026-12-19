package expo.modules.t3agentnotifications

import android.app.Notification
import android.app.PendingIntent
import android.os.Build
import androidx.core.app.NotificationCompat
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [24, 26, 33, 36], manifest = Config.NONE)
class AgentNotificationsGroupingTest : AgentNotificationsFixture() {
  @Test
  fun differentThreadsAndBatchedAlertsShareOneAppWideGroupAndSummary() {
    AgentNotifications.receive(
      context,
      update("thread-a", false) + mapOf(
        "alert_group" to "[\"env\",\"a\"]",
        "alert_title" to "Fix auth",
        "alert_body" to "Done: t3code",
        "alert_path" to "/threads/env/a",
      )
    )
    AgentNotifications.receive(
      context,
      update("thread-b", false) + mapOf(
        "alert_group" to "[\"env\",\"b\"]",
        "alert_title" to "Refactor API",
        "alert_body" to "Approval: web",
        "alert_path" to "/threads/env/b",
      )
    )
    val batch = (update("batch-cd", false) - "alert_group") + mapOf(
      "alert_title" to "2 agents finished",
      "alert_body" to "Thread C, Thread D",
      "alert_path" to "/",
    )
    AgentNotifications.receive(context, batch)

    val children = alertChildren()
    assertEquals(3, children.size)
    assertEquals(setOf("t3-agent-alert"), children.map { it.notification.group }.toSet())
    children.forEach { child ->
      assertFalse(child.notification.flags and Notification.FLAG_AUTO_CANCEL != 0)
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        assertEquals(
          NotificationCompat.GROUP_ALERT_CHILDREN,
          NotificationCompat.getGroupAlertBehavior(child.notification)
        )
      }
    }
    assertEquals(
      setOf(
        "t3code-dev://threads/env/a",
        "t3code-dev://threads/env/b",
        "t3code-dev://",
      ),
      children.map { shadowOf(it.notification.contentIntent).savedIntent.dataString }.toSet()
    )

    val summary = alertSummaries().single()
    assertEquals("t3-agent-alert-summary:t3-agent-alert", summary.tag)
    assertEquals(0, summary.id)
    assertEquals("t3-agent-alert", summary.notification.group)
    assertEquals("Agent alerts", summary.notification.extras.getString(Notification.EXTRA_TITLE))
    assertEquals("Agent updates", summary.notification.extras.getString(Notification.EXTRA_TEXT))
    assertNull(summary.notification.contentIntent)
    assertNull(summary.notification.sound)
    assertEquals(0, summary.notification.defaults)
    assertFalse(summary.notification.flags and Notification.FLAG_AUTO_CANCEL != 0)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      assertEquals(
        NotificationCompat.GROUP_ALERT_CHILDREN,
        NotificationCompat.getGroupAlertBehavior(summary.notification)
      )
    }
  }

  @Test
  fun replacingOneThreadsAlertKeepsOtherThreadsUnderTheSameSummary() {
    AgentNotifications.receive(
      context,
      update("single-a", false) + mapOf(
        "alert_group" to "[\"env\",\"a\"]",
        "alert_title" to "Thread A",
        "alert_path" to "/threads/env/a",
      )
    )
    AgentNotifications.receive(
      context,
      update("single-b", false) + mapOf(
        "alert_group" to "[\"env\",\"b\"]",
        "alert_title" to "Thread B",
        "alert_path" to "/threads/env/b",
      )
    )
    AgentNotifications.receive(
      context,
      update("repeat-c-1", false) + mapOf(
        "alert_group" to "[\"env\",\"c\"]",
        "alert_title" to "Thread C",
        "alert_path" to "/threads/env/c",
      )
    )
    AgentNotifications.receive(
      context,
      update("repeat-c-2", false) + mapOf(
        "alert_group" to "[\"env\",\"c\"]",
        "alert_title" to "Thread C",
        "alert_path" to "/threads/env/c",
      )
    )

    val children = alertChildren()
    assertEquals(3, children.size)
    assertEquals(1, alertSummaries().size)
    assertEquals(
      setOf("t3-agent-alert"),
      manager.activeNotifications.map { it.notification.group }.toSet()
    )
    assertEquals(
      setOf(
        "t3code-dev://threads/env/a",
        "t3code-dev://threads/env/b",
        "t3code-dev://threads/env/c",
      ),
      children
        .map { shadowOf(it.notification.contentIntent).savedIntent.dataString }
        .toSet()
    )
  }

  @Test
  fun openingAnAlertKeepsLaterThreadsAndClearsTheSummaryAfterTheLastTap() {
    AgentNotifications.receive(context, update("first", false))
    val firstTap = alertChildren().single().notification.contentIntent
    AgentNotifications.receive(
      context,
      update("second", false) + mapOf(
        "alert_group" to "environment/other",
        "alert_path" to "/threads/environment/other",
      )
    )

    assertEquals("t3code-dev://threads/environment/thread", openAlert(firstTap))
    assertEquals(1, alertSummaries().size)
    val remainingTap = alertChildren().single().notification.contentIntent
    assertEquals("t3code-dev://threads/environment/other", openAlert(remainingTap))
    assertTrue(manager.activeNotifications.isEmpty())
  }

  @Test
  fun openingAnOldAlertKeepsItsReplacement() {
    AgentNotifications.receive(context, update("first", false))
    val firstTap = alertChildren().single().notification.contentIntent
    AgentNotifications.receive(
      context,
      update("replacement", false) + ("alert_body" to "New alert")
    )

    assertEquals("t3code-dev://threads/environment/thread", openAlert(firstTap))
    val remaining = alertChildren().single().notification
    assertEquals("New alert", remaining.extras.getCharSequence(Notification.EXTRA_TEXT).toString())
    assertEquals(1, alertSummaries().size)
  }

  @Test
  fun openingAnAlertSkipsCancellationWhileAReplacementIsStillQueued() {
    AgentNotifications.receive(context, update("first", false))
    val first = alertChildren().single()
    val firstSummary = alertSummaries().single()
    AgentNotifications.receive(context, update("queued", false))

    // Model a snapshot taken before Android publishes the replacement.
    manager.notify(first.tag, first.id, first.notification)
    manager.notify(firstSummary.tag, firstSummary.id, firstSummary.notification)

    assertEquals(
      "t3code-dev://threads/environment/thread",
      openAlert(first.notification.contentIntent)
    )
    assertEquals(
      first.notification.contentIntent,
      alertChildren().single().notification.contentIntent
    )
    assertEquals(1, alertSummaries().size)
  }

  private fun openAlert(pendingIntent: PendingIntent): String? {
    val intent = shadowOf(pendingIntent).savedIntent
    val activity = Robolectric.buildActivity(
      AgentAlertOpenActivity::class.java,
      intent
    ).create().get()
    return shadowOf(activity).nextStartedActivity?.dataString
  }

  @Test
  fun ongoingActivityRemainsOutsideTheAppWideAlertGroup() {
    AgentNotifications.receive(
      context,
      update("thread-a", true) + mapOf(
        "alert_group" to "[\"env\",\"a\"]",
        "alert_path" to "/threads/env/a",
      )
    )
    AgentNotifications.receive(
      context,
      update("thread-b", true) + mapOf(
        "alert_group" to "[\"env\",\"b\"]",
        "alert_path" to "/threads/env/b",
      )
    )

    val activity = manager.activeNotifications.single { it.tag == "t3-agent-activity" }
    assertNotEquals("t3-agent-alert", activity.notification.group)
    assertEquals(2, alertChildren().size)
    assertEquals(1, alertSummaries().size)
  }

  @Test
  fun clearRemovesCurrentAndLegacyPerThreadSummaries() {
    val legacyChild = NotificationCompat.Builder(context, "agent-alerts")
      .setSmallIcon(R.drawable.agent_activity_mark)
      .setContentTitle("Old thread")
      .setContentText("Done: Legacy")
      .setGroup("[\"env\",\"legacy\"]")
      .build()
    val legacySummary = NotificationCompat.Builder(context, "agent-alerts")
      .setSmallIcon(R.drawable.agent_activity_mark)
      .setContentTitle("Old thread")
      .setGroup("[\"env\",\"legacy\"]")
      .setGroupSummary(true)
      .build()
    manager.notify("t3-agent-alert", "legacy-id".hashCode(), legacyChild)
    manager.notify("t3-agent-alert-summary:[\"env\",\"legacy\"]", 0, legacySummary)

    AgentNotifications.receive(
      context,
      update("new-thread", false) + mapOf(
        "alert_group" to "[\"env\",\"new\"]",
        "alert_title" to "New thread",
        "alert_body" to "Done: Current",
        "alert_path" to "/threads/env/new",
      )
    )

    assertEquals(
      1,
      manager.activeNotifications.count { it.tag == "t3-agent-alert-summary:t3-agent-alert" }
    )

    AgentNotifications.clear(context)
    assertTrue(manager.activeNotifications.isEmpty())
  }
}
