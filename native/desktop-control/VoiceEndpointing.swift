import Foundation

/// Decides when something said into the pill is over and should go to the agent. It has no clock
/// and no AppKit: the launcher feeds it the microphone level and the speech engine's results with
/// their times, calls `tick` often, and does what it returns.
struct VoiceEndpointer {
  enum Action: Equatable {
    /// Send this as the user's request. `revises` marks a resend of a request cut off moments ago.
    case send(String, revises: Bool)
    /// Ask the speech engine to make its volatile text final.
    case finalize
  }

  static let unfinished: Set<String> = [
    "a", "an", "the", "and", "or", "but", "so", "because", "for", "to", "of", "with", "in", "on", "at",
    "from", "about", "like", "is", "was", "are", "if", "that", "which", "my", "your", "um", "uh",
  ]

  /// Off: any lull in results sends what is shown, volatile text included. On: only the engine's
  /// final text is sent, once the microphone has been quiet for a pause that suits its last word.
  var careful: Bool

  /// Microphone level, 0–1 above the noise floor, that counts as speaking.
  static let speakingLevel = 0.08
  /// Quiet with volatile text before the engine is asked to make it final.
  static let finalizeAfter: TimeInterval = 1.2
  /// Quiet with volatile text after which it is sent as it stands, in case no final ever comes.
  static let giveUpAfter: TimeInterval = 6
  /// A request that ended unfinished is resent whole when more speech starts within this.
  static let reviseWithin: TimeInterval = 8
  /// Any request is resent whole when the person speaks again after at most this much quiet. The
  /// engine lags, so a send lands late; the quiet between the two stretches of speech is what counts.
  static let resumeWithin: TimeInterval = 4

  private var finals: [String] = []
  private var volatile = ""
  private var deadline: TimeInterval?
  private var lastVoice: TimeInterval = 0
  /// The microphone's own last sound of speech; results arrive late, so they don't move it.
  private var lastLoud: TimeInterval = 0
  private var started: TimeInterval?
  /// For the timing log: the first sound of speech since the last send.
  private var firstVoice: TimeInterval?
  /// For the timing log: the first and last sound of speech in what was last sent.
  private(set) var sentVoice: (start: TimeInterval, end: TimeInterval)?
  private var askedToFinalize = false
  private var lastSent: (text: String, at: TimeInterval, quietFrom: TimeInterval)?
  private var resumed: TimeInterval?
  /// Volatile words went out early: the engine is asked to finish them, and that final is dropped.
  private var owesFinalize = false
  private var dropFinalUntil: TimeInterval?

  init(careful: Bool) { self.careful = careful }

  var shown: String {
    (finals + [volatile]).joined(separator: " ").trimmingCharacters(in: .whitespaces)
  }

  mutating func reset() {
    finals = []
    volatile = ""
    deadline = nil
    started = nil
    firstVoice = nil
    askedToFinalize = false
  }

  mutating func heard(_ text: String, final: Bool, at now: TimeInterval) {
    if let until = dropFinalUntil {
      dropFinalUntil = nil
      if final, now <= until { return }
    }
    if started == nil { started = now }
    // New volatile words mean the person is still talking; a final only settles words already heard.
    if !final, !text.isEmpty, text != volatile {
      markVoice(at: now)
      lastVoice = max(lastVoice, now)
      askedToFinalize = false
    }
    if final {
      let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
      if !words.isEmpty { finals.append(words) }
      volatile = ""
    } else {
      volatile = text
    }
    deadline = now + legacyPause(after: shown)
  }

  mutating func level(_ level: Double, at now: TimeInterval) {
    guard level >= Self.speakingLevel else { return }
    markVoice(at: now)
    lastVoice = now
    lastLoud = now
    if lastSent != nil, resumed == nil { resumed = now }
  }

  /// A sound with no words that was followed by 2 s of quiet was noise, not the start of a request.
  private mutating func markVoice(at now: TimeInterval) {
    if firstVoice == nil || (shown.isEmpty && now - lastVoice > 2) { firstVoice = now }
  }

  mutating func tick(at now: TimeInterval) -> Action? {
    guard careful else {
      guard let deadline, now >= deadline else { return nil }
      return send(at: now)
    }
    if owesFinalize {
      owesFinalize = false
      return .finalize
    }
    let quiet = now - lastVoice
    if !volatile.isEmpty {
      if quiet >= Self.giveUpAfter { return send(at: now) }
      if quiet >= Self.finalizeAfter, !askedToFinalize {
        askedToFinalize = true
        return .finalize
      }
      return nil
    }
    guard !finals.isEmpty, quiet >= carefulPause(after: shown) else { return nil }
    return send(at: now)
  }

  /// Everything heard so far, now: Return, the send button, or the microphone turned off. The
  /// person chose to send it, so what they say next is a new request, never a revision of it.
  mutating func flush(at now: TimeInterval) -> Action? {
    let action = send(at: now)
    lastSent = nil
    resumed = nil
    return action
  }

  private mutating func send(at now: TimeInterval) -> Action? {
    let combined = (finals + (volatile.isEmpty ? [] : [volatile]))
      .joined(separator: " ")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let began = started ?? now
    sentVoice = firstVoice.map { ($0, lastVoice) }
    if careful, !volatile.isEmpty {
      owesFinalize = true
      dropFinalUntil = now + 3
    }
    reset()
    guard !combined.isEmpty else { return nil }
    guard careful else { return .send(combined, revises: false) }
    let resumedSoon = resumed.map { at in lastSent.map { at - $0.quietFrom <= Self.resumeWithin } ?? false } ?? false
    resumed = nil
    if let previous = lastSent,
      resumedSoon || (began - previous.at <= Self.reviseWithin && !Self.finished(previous.text))
    {
      let whole = "\(previous.text) \(combined)"
      lastSent = (whole, now, lastLoud)
      return .send(whole, revises: true)
    }
    lastSent = (combined, now, lastLoud)
    return .send(combined, revises: false)
  }

  static let fillers: Set<String> = ["um", "uh", "er", "erm", "hmm", "mm"]

  /// 3 s when the words trail off (a filler, even one the engine ended with a period; else a
  /// conjunction or a comma), 1.5 s after `.?!`, else 2 s. The engine adds periods at pauses
  /// mid-request too, so a period buys less than it seems.
  private func carefulPause(after words: String) -> TimeInterval {
    if Self.fillers.contains(Self.lastWord(words)) { return 3 }
    if Self.finished(words) { return 1.5 }
    return Self.trailsOff(words) ? 3 : 2
  }

  static func finished(_ words: String) -> Bool {
    words.last.map { ".?!".contains($0) } ?? false
  }

  /// 0.9 s after `.?!`, 1.3 s normally, 2.2 s while anything is volatile or the words trail off.
  private func legacyPause(after words: String) -> TimeInterval {
    if !volatile.isEmpty || Self.trailsOff(words) { return 2.2 }
    return Self.finished(words) ? 0.9 : 1.3
  }

  static func lastWord(_ words: String) -> String {
    words.lowercased().split(whereSeparator: { !$0.isLetter && $0 != "'" }).last.map(String.init) ?? ""
  }

  static func trailsOff(_ words: String) -> Bool {
    unfinished.contains(lastWord(words)) || words.hasSuffix(",") || words.hasSuffix("…")
  }
}
