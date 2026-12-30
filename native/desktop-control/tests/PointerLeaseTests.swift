import CoreGraphics
import Foundation

func checkPointerLease() {
  final class FakeCursor {
    var bgCount = 0
    var hideCount = 0
    var warps: [CGPoint] = []
    var now = Date(timeIntervalSince1970: 1_000)

    var visible: Bool { hideCount == 0 }

    func driver() -> PointerLeaseDriver {
      PointerLeaseDriver(
        acquireBackground: { self.bgCount += 1 },
        releaseBackground: { self.bgCount = max(0, self.bgCount - 1) },
        hideCursor: {
          self.hideCount += 1
          return true
        },
        showCursor: {
          self.hideCount = max(0, self.hideCount - 1)
        },
        isCursorVisible: { self.visible },
        warp: { self.warps.append($0) },
        clamp: { $0 },
        now: { self.now }
      )
    }
  }

  // 1. User takeover warps back to the parked cursor (+ delta) BEFORE showing the cursor.
  do {
    let fake = FakeCursor()
    var events: [String] = []
    var driver = fake.driver()
    driver.warp = { p in
      fake.warps.append(p)
      events.append("warp(\(Int(p.x)),\(Int(p.y)))")
    }
    driver.showCursor = {
      fake.hideCount = max(0, fake.hideCount - 1)
      events.append("show")
    }
    let lease = PointerLease(driver: driver)
    let parked = CGPoint(x: 200, y: 300)
    let agent = CGPoint(x: 1400, y: 500)
    let acquired = lease.take(currentPointer: parked, initialTarget: agent)
    check(acquired.acquired && acquired.parked == parked, "take acquires and records parked point")
    events.removeAll()

    let tookOver = lease.userTookOver(delta: CGVector(dx: 12, dy: -4))
    check(tookOver && !lease.isHeld && !lease.isHidden && fake.visible && fake.bgCount == 0,
      "user takeover drops hold, shows cursor, and balances background access")
    check(events == ["warp(212,296)", "show"],
      "user takeover warps back to parked + delta before showing the cursor")

    // A later release() after takeover is a no-op and does not warp again.
    events.removeAll()
    check(!lease.release() && events.isEmpty, "release after takeover does not re-warp")
  }

  // 2. Race regression: a keep-hidden tick running right after takeover/release never hides the cursor.
  do {
    let fake = FakeCursor()
    let lease = PointerLease(driver: fake.driver())
    _ = lease.take(currentPointer: CGPoint(x: 100, y: 100), initialTarget: CGPoint(x: 800, y: 400))
    _ = lease.userTookOver(delta: .zero)
    lease.rehideIfNeeded()
    check(fake.visible && !lease.isHidden && fake.bgCount == 0,
      "keep-hidden tick after takeover never leaves the cursor invisible")

    _ = lease.take(currentPointer: CGPoint(x: 100, y: 100), initialTarget: CGPoint(x: 800, y: 400))
    _ = lease.release()
    lease.rehideIfNeeded()
    check(fake.visible && !lease.isHidden && fake.bgCount == 0,
      "keep-hidden tick after release never leaves the cursor invisible")
  }

  // 3. Drifted hide count (> 1) is drained on show() so the cursor is visible on hand-back.
  do {
    let fake = FakeCursor()
    let lease = PointerLease(driver: fake.driver())
    _ = lease.take(currentPointer: CGPoint(x: 50, y: 50), initialTarget: CGPoint(x: 500, y: 500))
    // Simulate an extra CoreGraphics hide increment while hidden.
    fake.hideCount += 2
    _ = lease.userTookOver(delta: .zero)
    check(fake.visible && fake.hideCount == 0 && fake.bgCount == 0,
      "show drains extra hide counts so cursor is never left invisible")
  }

  // 4. Dead-man watchdog clears held, warps back to parked, shows cursor, and allows the next take().
  do {
    let fake = FakeCursor()
    let lease = PointerLease(driver: fake.driver())
    let parked = CGPoint(x: 320, y: 240)
    _ = lease.take(currentPointer: parked, initialTarget: CGPoint(x: 1200, y: 600))
    fake.now = fake.now.addingTimeInterval(2.0)
    check(lease.expireLease(timeout: 1.0), "watchdog expires stale pointer lease")
    check(!lease.isHeld && !lease.isHidden && fake.visible && fake.bgCount == 0,
      "watchdog clears held and restores cursor visibility")
    check(fake.warps.last == parked, "watchdog warps cursor back to parked position")
    let second = lease.take(currentPointer: CGPoint(x: 400, y: 400), initialTarget: CGPoint(x: 900, y: 500))
    check(second.acquired, "next take succeeds cleanly after watchdog expiry")
    _ = lease.release()
  }

  // 5. While actively held, rehideIfNeeded re-hides if another app un-hid the cursor.
  do {
    let fake = FakeCursor()
    let lease = PointerLease(driver: fake.driver())
    _ = lease.take(currentPointer: CGPoint(x: 10, y: 10), initialTarget: CGPoint(x: 200, y: 200))
    fake.hideCount = 0
    lease.rehideIfNeeded()
    check(!fake.visible && lease.isHidden, "rehideIfNeeded re-hides when another app shows the cursor mid-turn")
    _ = lease.release()
    check(fake.visible && !lease.isHidden && fake.bgCount == 0, "release after rehide leaves cursor visible")
  }
}
