package com.margelo.nitro.app.t3uikit

import android.content.DialogInterface
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test

class AlertButtonSlotsTest {
  @Test
  fun threeButtonsWithCancelLastAssignsDistinctSlotsWithoutDroppingFirstAction() {
    val slots = assignAlertButtonSlots(listOf("default", "destructive", "cancel"))

    assertArrayEquals(
      intArrayOf(
        DialogInterface.BUTTON_NEUTRAL,
        DialogInterface.BUTTON_POSITIVE,
        DialogInterface.BUTTON_NEGATIVE,
      ),
      slots,
    )
  }

  @Test
  fun threeButtonsWithCancelFirstOrMiddleKeepsExpectedSlots() {
    assertArrayEquals(
      intArrayOf(
        DialogInterface.BUTTON_NEGATIVE,
        DialogInterface.BUTTON_NEUTRAL,
        DialogInterface.BUTTON_POSITIVE,
      ),
      assignAlertButtonSlots(listOf("cancel", "default", "destructive")),
    )
    assertArrayEquals(
      intArrayOf(
        DialogInterface.BUTTON_NEGATIVE,
        DialogInterface.BUTTON_NEUTRAL,
        DialogInterface.BUTTON_POSITIVE,
      ),
      assignAlertButtonSlots(listOf("cancel", "destructive", "default")),
    )
    assertArrayEquals(
      intArrayOf(
        DialogInterface.BUTTON_NEUTRAL,
        DialogInterface.BUTTON_NEGATIVE,
        DialogInterface.BUTTON_POSITIVE,
      ),
      assignAlertButtonSlots(listOf("default", "cancel", "default")),
    )
  }

  @Test
  fun threeButtonsWithoutCancelPreservesLeftToRightOrder() {
    val slots = assignAlertButtonSlots(listOf("default", "default", "destructive"))

    assertArrayEquals(
      intArrayOf(
        DialogInterface.BUTTON_NEUTRAL,
        DialogInterface.BUTTON_NEGATIVE,
        DialogInterface.BUTTON_POSITIVE,
      ),
      slots,
    )
  }

  @Test
  fun twoButtonsAndSingleButtonHandleAllCancelPositions() {
    assertArrayEquals(
      intArrayOf(DialogInterface.BUTTON_NEGATIVE, DialogInterface.BUTTON_POSITIVE),
      assignAlertButtonSlots(listOf("cancel", "default")),
    )
    assertArrayEquals(
      intArrayOf(DialogInterface.BUTTON_POSITIVE, DialogInterface.BUTTON_NEGATIVE),
      assignAlertButtonSlots(listOf("default", "cancel")),
    )
    assertArrayEquals(
      intArrayOf(DialogInterface.BUTTON_NEGATIVE, DialogInterface.BUTTON_POSITIVE),
      assignAlertButtonSlots(listOf("destructive", "default")),
    )
    assertArrayEquals(
      intArrayOf(DialogInterface.BUTTON_NEGATIVE),
      assignAlertButtonSlots(listOf("cancel")),
    )
    assertArrayEquals(
      intArrayOf(DialogInterface.BUTTON_POSITIVE),
      assignAlertButtonSlots(listOf("default")),
    )
  }

  @Test
  fun everyStyleCombinationUpToThreeButtonsUsesDistinctValidSlots() {
    val validSlots = setOf(
      DialogInterface.BUTTON_POSITIVE,
      DialogInterface.BUTTON_NEGATIVE,
      DialogInterface.BUTTON_NEUTRAL,
    )
    val allStyles = listOf("default", "destructive", "cancel")

    for (count in 1..3) {
      val combinations = mutableListOf(emptyList<String>())
      repeat(count) {
        val next = mutableListOf<List<String>>()
        for (prefix in combinations) {
          for (style in allStyles) next.add(prefix + style)
        }
        combinations.clear()
        combinations.addAll(next)
      }
      for (styles in combinations) {
        val slots = assignAlertButtonSlots(styles)
        assertEquals("Slot count for $styles", styles.size, slots.size)
        assertEquals("Distinct slots for $styles", styles.size, slots.toSet().size)
        for (slot in slots) {
          assertEquals("Valid slot $slot for $styles", true, slot in validSlots)
        }
      }
    }
  }
}
