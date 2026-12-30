import Foundation

let screenLockWatch = ScreenLockWatch { launcher.screen(isLocked: $0) }

extension Launcher {
  /// As if the user switched the microphone off and, after the lock, on again. Work goes on meanwhile.
  func screen(isLocked: Bool) {
    guard isLocked else {
      let state = screenLock.unlocked()
      guard state != .off, state == .listening || sessionVoice, !listening else { return }
      sessionMood.sleeping = state == .sleeping
      return toggleListening()
    }
    // A held key opened it only for as long as it is held.
    let held = talk != .none || closing
    if talk == .armed { controlKey(.abandoned) }
    screenLock.locked(while: held || !listening ? .off : asleep ? .sleeping : .listening)
    if listening { stopListening() }
  }
}
