package com.t3tools.links

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class DriveLinksTest {
  private val domain = "example.org"
  private val drive = "https://drive.$domain"
  private val pages = "https://drive-pages.$domain"

  @Test
  fun mapsHostedPagesToReaderVersionsAndPreservesDirectLinks() {
    assertEquals("$drive/#/item/demo/read/latest", driveLinkUrl("$pages/demo/", domain))
    assertEquals("$drive/#/item/demo/read/3", driveLinkUrl("$pages/demo/v3/", domain))
    val directLinks = listOf(
      "$pages/demo/v3/chart.html",
      "$pages/demo/?mode=full#results",
      "$drive/#/folder/inbox",
      "$drive/download/demo/v2/report%20one.pdf",
    )
    for (url in directLinks) {
      assertEquals(url, driveLinkUrl(url, domain))
    }
  }

  @Test
  fun onlyHandlesConfiguredHttpsOrigins() {
    assertNull(driveLinkUrl("$pages/demo/", ""))
    assertNull(driveLinkUrl("$drive.evil.example/demo/", domain))
    assertNull(driveLinkUrl("$drive@other.example/demo/", domain))
    assertNull(driveLinkUrl("https://drive-user@drive.$domain/", domain))
    assertNull(driveLinkUrl("$drive:8443/", domain))
    assertNull(driveLinkUrl("http://drive.$domain/", domain))
  }
}
