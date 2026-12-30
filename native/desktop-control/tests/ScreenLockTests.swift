import Foundation

/// The lock events are the test's own, under names no other app listens to.
func checkScreenLock() {
  func after(_ state: TandemCall.Listening, _ meanwhile: [TandemCall.Listening] = []) -> TandemCall.Listening {
    var lock = ScreenLock()
    lock.locked(while: state)
    // macOS can say it twice, and by then the microphone is off.
    lock.locked(while: .off)
    for state in meanwhile { _ = lock.sets(state) }
    return lock.unlocked()
  }
  check(
    after(.listening) == .listening && after(.sleeping) == .sleeping && after(.off) == .off,
    "the microphone goes back to what it did before the screen was locked")
  check(
    after(.listening, [.sleeping]) == .sleeping && after(.sleeping, [.off]) == .off
      && after(.off, [.sleeping]) == .off,
    "switched off or to sleep while the screen is locked, it stays so, and nothing switches it on")
  var lock = ScreenLock()
  lock.locked(while: .listening)
  let isOn = (lock.sets(.listening), lock.sets(.off))
  _ = lock.sets(.listening)
  let first = lock.unlocked()
  check(
    isOn == (nil, false) && first == .off && lock.unlocked() == .off && !lock.isLocked,
    "asked to listen while it is locked, the helper says it can't")

  let center = DistributedNotificationCenter.default()
  let id = "local.scratch.screen-lock.\(ProcessInfo.processInfo.processIdentifier)"
  let names = (locked: "\(id).locked", unlocked: "\(id).unlocked")
  var seen: [Bool] = []
  center.suspended = true
  let watch = ScreenLockWatch(isLocked: true, names: names) { seen.append($0) }
  let onStart = seen
  for name in [names.unlocked, names.locked] {
    let before = seen.count
    center.postNotificationName(Notification.Name(name), object: nil, deliverImmediately: false)
    let end = Date(timeIntervalSinceNow: 5)
    while seen.count == before, Date() < end { RunLoop.main.run(mode: .default, before: end) }
  }
  center.suspended = false
  withExtendedLifetime(watch) {}
  check(
    onStart == [true] && seen == [true, false, true],
    "a screen that is already locked counts from the start, and events come while the app isn't active")
}
