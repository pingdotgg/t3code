import CoreGraphics
import Foundation

/// Reads two gestures from the Control key: a quick double press, and a tap followed by a press held
/// for a second, which is push-to-talk. Any other key, button or scroll while they are being made
/// means Control is being used for something else.
struct ControlKeyGesture {
  enum Action: Equatable {
    /// The second press began. What is said from here on counts if it turns out to be a hold.
    case pressed
    /// The second press was neither a hold nor a double press.
    case abandoned
    case doublePress
    case hold
    case holdEnded
  }

  static let quick: TimeInterval = 0.45
  static let holdAfter: TimeInterval = 1

  private enum Phase {
    case idle
    case first(TimeInterval)
    case tapped(TimeInterval)
    case second(TimeInterval)
    case holding
  }
  private var phase = Phase.idle

  mutating func down(at now: TimeInterval) -> Action? {
    if case .tapped(let released) = phase, now - released < Self.quick {
      phase = .second(now)
      return .pressed
    }
    phase = .first(now)
    return nil
  }

  mutating func up(at now: TimeInterval) -> Action? {
    defer {
      if case .first(let pressed) = phase, now - pressed < Self.quick {
        phase = .tapped(now)
      } else {
        phase = .idle
      }
    }
    switch phase {
    case .second(let pressed): return now - pressed < Self.quick ? .doublePress : .abandoned
    case .holding: return .holdEnded
    case .idle, .first, .tapped: return nil
    }
  }

  /// Another key, button or scroll.
  mutating func interrupted() -> Action? {
    defer { phase = .idle }
    switch phase {
    case .second: return .abandoned
    case .holding: return .holdEnded
    case .idle, .first, .tapped: return nil
    }
  }

  mutating func tick(at now: TimeInterval) -> Action? {
    guard case .second(let pressed) = phase, now - pressed >= Self.holdAfter else { return nil }
    phase = .holding
    return .hold
  }
}

/// Feeds the gesture from the event tap, on the main thread. Only the live session has it.
final class ControlKeyWatcher {
  private static let otherModifiers: CGEventFlags = [
    .maskShift, .maskCommand, .maskAlternate, .maskSecondaryFn,
  ]
  private var gesture = ControlKeyGesture()
  private var held = false
  private let enabled: () -> Bool
  private let perform: (ControlKeyGesture.Action) -> Void

  init(enabled: @escaping () -> Bool, perform: @escaping (ControlKeyGesture.Action) -> Void) {
    self.enabled = enabled
    self.perform = perform
  }

  func saw(_ type: CGEventType, keyCode: Int64, flags: CGEventFlags, at now: TimeInterval) {
    let action = read(type, keyCode: keyCode, flags: flags, at: now)
    guard let action, enabled() else { return }
    perform(action)
    guard action == .pressed else { return }
    DispatchQueue.main.asyncAfter(deadline: .now() + ControlKeyGesture.holdAfter) { [weak self] in
      self?.tick(at: ProcessInfo.processInfo.systemUptime)
    }
  }

  func tick(at now: TimeInterval) {
    guard let action = gesture.tick(at: now), enabled() else { return }
    perform(action)
  }

  /// macOS switched the event tap off for a while, so it can have missed Control go up or down.
  func isBack(controlIsDown: Bool) {
    guard controlIsDown != held else { return }
    held = controlIsDown
    if let action = gesture.interrupted(), enabled() { perform(action) }
  }

  private func read(
    _ type: CGEventType, keyCode: Int64, flags: CGEventFlags, at now: TimeInterval
  ) -> ControlKeyGesture.Action? {
    switch type {
    case .flagsChanged:
      let control = keyCode == 59 || keyCode == 62
      let down = flags.contains(.maskControl)
      guard control, down != held else { return gesture.interrupted() }
      held = down
      guard flags.isDisjoint(with: Self.otherModifiers) else { return gesture.interrupted() }
      return down ? gesture.down(at: now) : gesture.up(at: now)
    case .keyDown, .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel:
      return gesture.interrupted()
    default:
      return nil
    }
  }
}
