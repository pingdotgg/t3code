import CoreGraphics
import Foundation

/// Platform hooks for `PointerLease` so cursor-hiding and takeover invariants can be unit-tested
/// without touching the live macOS display cursor.
struct PointerLeaseDriver {
  var acquireBackground: () -> Void
  var releaseBackground: () -> Void
  var hideCursor: () -> Bool
  var showCursor: () -> Void
  var isCursorVisible: () -> Bool?
  var warp: (CGPoint) -> Void
  var clamp: (CGPoint) -> CGPoint
  var now: () -> Date
}

/// Thread-safe state machine for borrowing the user's real pointer during a Tandem turn.
/// All cursor-visibility calls (`hideCursor`, `showCursor`, `rehideIfNeeded`) run under `lock` so
/// the 60 Hz keep-hidden timer can never re-hide the cursor after `release()` or `userTookOver()`.
final class PointerLease {
  private static let maxShowDrainAttempts = 16

  private let lock = NSLock()
  private let driver: PointerLeaseDriver

  private var held = false
  private var hidden = false
  private var parked = CGPoint.zero
  private var userMoved = false
  private var heartbeat: Date
  private var _agentLocation: CGPoint?

  init(driver: PointerLeaseDriver) {
    self.driver = driver
    self.heartbeat = driver.now()
  }

  var isHeld: Bool { lock.withLock { held } }
  var isHidden: Bool { lock.withLock { hidden } }
  var parkedLocation: CGPoint? { lock.withLock { held ? parked : nil } }
  var hasAgentLocation: Bool { lock.withLock { _agentLocation != nil } }

  func agentLocation(fallback: () -> CGPoint) -> CGPoint {
    lock.withLock { _agentLocation } ?? fallback()
  }

  func setAgentLocation(_ point: CGPoint) {
    lock.withLock { _agentLocation = point }
  }

  func resetAgentLocation() {
    lock.withLock { _agentLocation = nil }
  }

  func renew() {
    lock.withLock { heartbeat = driver.now() }
  }

  /// Acquires pointer control for a turn (no-op if already held).
  func take(currentPointer: CGPoint, initialTarget: CGPoint? = nil) -> (acquired: Bool, parked: CGPoint) {
    lock.withLock {
      heartbeat = driver.now()
      if held { return (false, parked) }
      held = true
      parked = currentPointer
      userMoved = false
      let target = _agentLocation ?? initialTarget ?? parked
      _agentLocation = target
      hideLocked()
      if hypot(target.x - parked.x, target.y - parked.y) > 0.5 {
        driver.warp(driver.clamp(target))
      }
      return (true, parked)
    }
  }

  /// Immediate hand-back when the user physically moves or clicks mid-action.
  /// Warps back to where the user's parked cursor was (+ their physical delta) before showing
  /// the real cursor, so taking over never teleports the mouse to Tandem's position.
  func userTookOver(delta: CGVector = .zero) -> Bool {
    lock.withLock {
      guard held else { return false }
      held = false
      userMoved = true
      let restore = driver.clamp(CGPoint(x: parked.x + delta.dx, y: parked.y + delta.dy))
      driver.warp(restore)
      showLocked()
      return true
    }
  }

  /// Releases pointer control at the end of a turn, restoring the parked position unless the user
  /// already took over.
  func release() -> Bool {
    lock.withLock {
      guard held || hidden else { return false }
      let restoreTo = (held && !userMoved) ? parked : nil
      held = false
      if let restoreTo {
        driver.warp(driver.clamp(restoreTo))
      }
      showLocked()
      return true
    }
  }

  /// Called by the 60 Hz keep-hidden timer after checking session activity. Re-checks `held && hidden`
  /// inside `lock` so a tick in flight during `release()` or `userTookOver()` can never leave the
  /// cursor hidden after hand-back.
  func rehideIfNeeded() {
    lock.withLock {
      guard held && hidden else { return }
      if driver.isCursorVisible() == true {
        driver.showCursor()
        _ = driver.hideCursor()
      }
    }
  }

  /// Dead-man watchdog: if no heartbeat arrived within `timeout`, drops the hold, warps back to
  /// `parked`, and guarantees the cursor is visible again.
  func expireLease(timeout: TimeInterval = 1.0) -> Bool {
    lock.withLock {
      guard (held || hidden), driver.now().timeIntervalSince(heartbeat) > timeout else { return false }
      let restoreTo = (held && !userMoved) ? parked : nil
      held = false
      if let restoreTo {
        driver.warp(driver.clamp(restoreTo))
      }
      showLocked()
      return true
    }
  }

  private func hideLocked() {
    guard !hidden else { return }
    hidden = true
    driver.acquireBackground()
    if !driver.hideCursor() {
      driver.releaseBackground()
      hidden = false
    }
  }

  private func showLocked() {
    guard hidden else { return }
    hidden = false
    driver.showCursor()
    // Drain any drifted CoreGraphics hide count while background cursor access is still held.
    var attempts = 1
    while driver.isCursorVisible() == false && attempts < Self.maxShowDrainAttempts {
      driver.showCursor()
      attempts += 1
    }
    driver.releaseBackground()
  }
}
