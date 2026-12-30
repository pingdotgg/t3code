import Foundation

/// What the live session's pill shows. The pill is one size in every state, so each part here has a
/// fixed place: the logo's spot on the left, one or two words, and the microphone on the right.
struct SessionPillState: Equatable {
  enum Mark { case logo, fadedLogo, moon, stop }
  enum Mic { case open, waiting, crossed }

  static let width: Double = 184
  static let height: Double = 36

  var listening = false
  /// The microphone is open, but only to hear the user call Tandem back.
  var sleeping = false
  var working = false
  /// An approval is waiting for the user's yes.
  var asking = false
  var failed = false
  /// The voice goes to Google, which the pill must keep saying while it does.
  var toGoogle = false
  var status = ""

  var mark: Mark {
    if working || asking { return .stop }
    if sleeping { return .moon }
    return listening ? .logo : .fadedLogo
  }

  var mic: Mic {
    if sleeping { return .waiting }
    return listening ? .open : .crossed
  }

  var words: String {
    if failed { return "Problem" }
    if working || asking, !status.isEmpty { return status }
    if sleeping { return "Sleeping" }
    if listening { return toGoogle ? "To Google" : "Listening" }
    return "Off"
  }

  var dimmed: Bool { mark == .fadedLogo && !failed }
}

/// Whether the user is heard right now. It outlasts the short gaps between words, so the ring holds
/// steady through a sentence.
struct HearingGate {
  static let loud = 0.04
  static let hold: TimeInterval = 0.6
  private var lastLoud = -TimeInterval.infinity

  mutating func hears(_ level: Double, at now: TimeInterval) -> Bool {
    if level > Self.loud { lastLoud = now }
    return now - lastLoud < Self.hold
  }
}
