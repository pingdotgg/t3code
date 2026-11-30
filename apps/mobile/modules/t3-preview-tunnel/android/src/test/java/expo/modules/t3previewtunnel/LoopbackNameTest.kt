package expo.modules.t3previewtunnel

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LoopbackNameTest {
  @Test
  fun localhostNamesAndLoopbackLiteralsAreLoopback() {
    val names = listOf(
      "localhost",
      "LOCALHOST.",
      "app.localhost",
      "127.0.0.1",
      "127.8.9.10",
      "::1",
      "[::1]"
    )
    for (name in names) {
      assertTrue(name, isLoopbackName(name))
    }
  }

  @Test
  fun otherHostsAreNot() {
    for (name in listOf("10.0.0.1", "128.0.0.1", "127.0.0.256", "::2", "localhost.example", "")) {
      assertFalse(name, isLoopbackName(name))
    }
  }

  @Test
  fun namesThatOnlyLookLikeLiteralsAreNeverResolved() {
    for (name in listOf("dead.be", "127.1", "2130706433", "0x7f.0.0.1")) {
      assertFalse(name, isLoopbackName(name))
    }
  }
}
