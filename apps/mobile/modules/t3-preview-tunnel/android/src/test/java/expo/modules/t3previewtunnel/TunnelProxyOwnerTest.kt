package expo.modules.t3previewtunnel

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TunnelProxyOwnerTest {
  private val calls = mutableListOf<String>()
  private val rejected = mutableSetOf<String>()
  private val owner = TunnelProxyOwner<String>(
    route = { view ->
      calls += "route $view"
      view !in rejected
    },
    clear = { calls += "clear" },
  )

  @Test
  fun anOlderViewLeavingKeepsTheNewerViewsRouting() {
    owner.attach("pane")
    owner.attach("fullscreen")
    owner.detach("pane")
    assertEquals(listOf("route pane", "route fullscreen"), calls)

    owner.detach("fullscreen")
    assertEquals(listOf("route pane", "route fullscreen", "clear"), calls)
  }

  @Test
  fun theNewestViewLeavingHandsTheRoutingBack() {
    owner.attach("pane")
    owner.attach("fullscreen")
    owner.detach("fullscreen")
    assertEquals(listOf("route pane", "route fullscreen", "route pane"), calls)
  }

  @Test
  fun aReattachedViewBecomesTheNewest() {
    owner.attach("a")
    owner.attach("b")
    owner.detach("a")
    owner.attach("a")
    owner.detach("b")
    owner.detach("a")
    assertEquals(listOf("route a", "route b", "route a", "clear"), calls)
  }

  @Test
  fun aViewThatCannotRouteNeverTakesTheRoutingAway() {
    owner.attach("a")
    rejected += "b"
    assertFalse(owner.attach("b"))
    owner.detach("b")
    assertEquals(listOf("route a", "route b"), calls)

    assertTrue(owner.attach("c"))
    owner.detach("c")
    assertEquals(listOf("route a", "route b", "route c", "route a"), calls)
  }

  @Test
  fun aViewThatNeverAttachedChangesNothing() {
    owner.detach("stranger")
    assertEquals(emptyList<String>(), calls)
  }
}
