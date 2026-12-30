import CoreGraphics
import Foundation

/// What the microphone goes back to once the screen is unlocked. Locked, it hears nothing.
struct ScreenLock {
  private(set) var isLocked = false
  private var after = TandemCall.Listening.off

  mutating func locked(while state: TandemCall.Listening) {
    guard !isLocked else { return }
    isLocked = true
    after = state
  }

  mutating func unlocked() -> TandemCall.Listening {
    defer { self = ScreenLock() }
    return after
  }

  /// Someone sets the microphone meanwhile, such as the session for the last words before the lock. It
  /// can stay off or asleep afterwards, but nothing switches it on: nil, as when the pill can't show it.
  mutating func sets(_ state: TandemCall.Listening) -> Bool? {
    if after != .off { after = state }
    return state == .off ? false : nil
  }
}

/// macOS says when the screen locks and unlocks, but not on start that it already is.
final class ScreenLockWatch: NSObject {
  private let onChange: (Bool) -> Void

  init(
    center: DistributedNotificationCenter = .default(),
    isLocked: Bool = (CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool
      ?? false,
    names: (locked: String, unlocked: String) = ("com.apple.screenIsLocked", "com.apple.screenIsUnlocked"),
    onChange: @escaping (Bool) -> Void
  ) {
    self.onChange = onChange
    super.init()
    // AppKit holds these back while the app isn't the active one, which the helper never is.
    for (name, selector) in [(names.locked, #selector(locked)), (names.unlocked, #selector(unlocked))] {
      center.addObserver(
        self, selector: selector, name: Notification.Name(name), object: nil,
        suspensionBehavior: .deliverImmediately)
    }
    if isLocked { onChange(true) }
  }

  @objc private func locked() { onChange(true) }
  @objc private func unlocked() { onChange(false) }
}
