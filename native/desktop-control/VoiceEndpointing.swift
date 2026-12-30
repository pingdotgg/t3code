import Foundation

/// The speech engine reports a breath or a click as "." or "…", which is not something said.
func isMeaningfulUtterance(_ text: String) -> Bool {
  text.contains { !$0.isWhitespace && !$0.isPunctuation }
}

/// What an agent's request to turn listening on or off does. The microphone never goes on while the
/// pill can't be seen, so the user always sees that it is listening.
enum ListeningChange: Equatable {
  case none, start, stop, refuse

  static func from(listening: Bool, to on: Bool, pillCanShow: Bool) -> ListeningChange {
    if on == listening { return .none }
    if !on { return .stop }
    return pillCanShow ? .start : .refuse
  }
}

/// What the words said into the pill are worth: whether to stop the running actions for them, and
/// whether there is enough of them to send.
enum VoiceIntent {
  private static let stopPhrases = [
    "stop", "cancel", "wait", "hold on", "never mind", "nevermind", "abort", "don't", "do not",
  ]

  /// Openers and fillers that say nothing to act on by themselves.
  private static let openers: Set<String> = [
    "um", "uh", "er", "erm", "hmm", "mm", "hey", "hi", "ok", "okay", "so", "well", "and", "then", "now",
    "just", "actually", "tandem", "can", "could", "would", "will", "you", "please", "i", "i'd", "want",
    "need", "like", "to", "the", "a", "an", "let's", "lets", "open", "go", "me", "my",
  ]

  private static func words(_ text: String) -> [String] {
    text.lowercased().replacingOccurrences(of: "’", with: "'")
      .split(whereSeparator: { !$0.isLetter && !$0.isNumber && $0 != "'" }).map(String.init)
  }

  /// How many times the words tell Tandem to stop.
  static func stopCount(_ text: String) -> Int {
    let padded = " \(words(text).joined(separator: " ")) "
    return stopPhrases.reduce(0) { $0 + padded.components(separatedBy: " \($1) ").count - 1 }
  }

  /// New speech ends the running batch only when it says to stop or replaces what was said before;
  /// anything else waits its turn.
  static func interrupts(_ text: String, revises: Bool) -> Bool { revises || stopCount(text) > 0 }

  /// Only a stop and nothing else, which the live session leaves as the one thing words do at once.
  static func standaloneStop(_ text: String) -> Bool {
    words(text).filter { $0 != "tandem" && $0 != "please" } == ["stop"]
  }

  /// Punctuation alone, such as "…", is never a request.
  static func hasContent(_ text: String) -> Bool {
    isMeaningfulUtterance(text) && !words(text).isEmpty
  }

  /// More than openers and fillers, or a word that stops.
  static func actionable(_ text: String) -> Bool {
    stopCount(text) > 0 || words(text).contains { !openers.contains($0) }
  }
}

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
  /// For the timing log: the microphone's last loud sound in this utterance (ignoring late results).
  private var lastLoudInUtterance: TimeInterval?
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
    lastLoudInUtterance = nil
    askedToFinalize = false
  }

  mutating func heard(_ text: String, final: Bool, at now: TimeInterval) {
    if let until = dropFinalUntil {
      dropFinalUntil = nil
      if final, now <= until { return }
    }
    if !text.isEmpty, !isMeaningfulUtterance(text) {
      // A final still settles (to nothing) the volatile words it covers.
      if final { volatile = "" }
      return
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
      if !words.isEmpty {
        if firstVoice == nil { markVoice(at: now) }
        finals.append(words)
      }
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
    lastLoudInUtterance = now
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
    let action = send(at: now, asked: true)
    lastSent = nil
    resumed = nil
    return action
  }

  /// `asked`: the person chose to send, so a bare opener goes too.
  private mutating func send(at now: TimeInterval, asked: Bool = false) -> Action? {
    let combined = (finals + (volatile.isEmpty ? [] : [volatile]))
      .joined(separator: " ")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    // "Um", "can you", "open": kept, so it goes out together with what follows.
    if !asked, VoiceIntent.hasContent(combined), !VoiceIntent.actionable(combined) {
      deadline = nil
      return nil
    }
    let began = started ?? now
    let voiceEnd = lastLoudInUtterance ?? (lastVoice > 0 ? lastVoice : firstVoice)
    sentVoice = firstVoice.flatMap { start in voiceEnd.map { (start, max(start, $0)) } }
    if careful, !volatile.isEmpty {
      owesFinalize = true
      dropFinalUntil = now + 3
    }
    reset()
    guard isMeaningfulUtterance(combined) else { return nil }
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

/// Real-time clause-streaming voice endpointer (behind `desktopControlRealtimeVoice`).
/// Emits at most two settled-clause drafts and always emits one `final` revision per utterance.
struct RealtimeVoiceEndpointer {
  struct Utterance: Equatable {
    let id: String
    let rev: Int
    let final: Bool
    let continuation: Bool
    let text: String
    /// Ends the running batch: it revises what was sent, or newly says to stop.
    let interrupt: Bool
    let voiceStart: TimeInterval?
    let voiceEnd: TimeInterval?
    var otherAccount = false
  }

  enum Action: Equatable {
    case send(Utterance)
    case finalize
  }

  static let speakingLevel = VoiceEndpointer.speakingLevel
  static let wordStableAfter: TimeInterval = 0.3
  static let lastWordStableAfter: TimeInterval = 0.5
  static let firstDraftMinWords = 4
  static let secondDraftMinNewWords = 4
  static let secondDraftMinGap: TimeInterval = 1.0
  static let maxDrafts = 2
  static let trailingPause: TimeInterval = 1.5
  static let sentencePause: TimeInterval = 0.6
  static let defaultPause: TimeInterval = 0.8
  static let maxQuietCap: TimeInterval = 3.0
  static let finalizeTimeout: TimeInterval = 0.4
  static let clauseJoiners: Set<String> = ["and", "then", "but", "so"]

  private var utteranceId: String?
  private var rev = 0
  private var draftsSent = 0
  private var finals: [String] = []
  private var volatileRaw = ""
  private var volatileWords: [(word: String, since: TimeInterval)] = []
  private var firstVoice: TimeInterval?
  private var lastLoud: TimeInterval?
  private var lastVoice: TimeInterval = 0
  private var lastDraftAt: TimeInterval?
  private var lastSentText = ""
  private var finalizingSince: TimeInterval?
  /// Since when the audio of a call that ended is heard again, and the words that were in it.
  private var again: (from: TimeInterval, words: String?)?
  /// What the call had shown of this utterance.
  private var stands: String?
  /// Whether some of this utterance was said before the TruSphere account changed.
  private(set) var isOthers = false
  private var nextId: () -> String

  init(nextId: @escaping () -> String = { "u-\(UUID().uuidString.prefix(8).lowercased())" }) {
    self.nextId = nextId
  }

  var shown: String {
    (finals + (volatileRaw.isEmpty ? [] : [volatileRaw]))
      .joined(separator: " ")
      .trimmingCharacters(in: .whitespacesAndNewlines)
  }

  /// It shows words that can still change, or none yet in place of those the call had shown.
  var isOpen: Bool { !volatileRaw.isEmpty || (stands != nil && shown.isEmpty) }

  /// How long ago the microphone last heard a voice in this utterance, or first heard what is
  /// being heard again.
  func quiet(at now: TimeInterval) -> TimeInterval? {
    if let again, lastLoud == nil || again.words.map({ $0 == Self.normalize(shown) }) ?? true {
      return now - again.from
    }
    return lastLoud.map { max(0, now - $0) }
  }

  /// Until `heardAgain`, words are from audio the call left, which begins at `start`.
  mutating func hearsAgain(from start: TimeInterval) {
    again = (max(start, firstVoice ?? start), nil)
  }

  /// All of that audio was heard. What was in it replaces all the call had shown. `newFrom`: nothing
  /// was in it, and the words so far were said after it, from then on.
  mutating func heardAgain(at now: TimeInterval, newFrom: TimeInterval? = nil) -> Action? {
    if let newFrom {
      let next = self
      let action = callStands(at: now)
      again = nil
      if action != nil {
        finals = next.finals
        volatileRaw = next.volatileRaw
        volatileWords = next.volatileWords
        firstVoice = min(newFrom, next.lastLoud ?? next.lastVoice)
        lastLoud = next.lastLoud
        isOthers = next.isOthers
      }
      return action
    }
    let words = Self.normalize(shown)
    if words.isEmpty, let action = callStands(at: now) { return action }
    stands = nil
    again = words.isEmpty ? nil : again.map { ($0.from, words) }
    return nil
  }

  /// What the call had shown is all there will be of what is still to be heard again.
  mutating func callStands(at now: TimeInterval) -> Action? {
    guard let stands else { return nil }
    return emit(text: stands, final: true, at: now)
  }

  /// Names the utterance being said now, as the drafts and final that follow will.
  mutating func currentId() -> String {
    let id = utteranceId ?? nextId()
    utteranceId = id
    return id
  }

  mutating func reset() {
    utteranceId = nil
    rev = 0
    draftsSent = 0
    finals = []
    volatileRaw = ""
    volatileWords = []
    firstVoice = nil
    lastLoud = nil
    lastDraftAt = nil
    lastSentText = ""
    finalizingSince = nil
    stands = nil
    isOthers = false
  }

  /// What is shown now, if anything, was said before the account changed.
  mutating func accountChanged() {
    if !shown.isEmpty { isOthers = true }
  }

  /// Hears an utterance again that the call had shown as `words`.
  mutating func resume(_ id: String, shown words: String, at now: TimeInterval) {
    reset()
    utteranceId = id
    stands = words
    firstVoice = again?.from ?? now
    lastVoice = now
  }

  mutating func level(_ level: Double, at now: TimeInterval) {
    guard level >= Self.speakingLevel else { return }
    markVoice(at: now)
    lastLoud = now
    lastVoice = now
    finalizingSince = nil
  }

  mutating func heard(_ text: String, final: Bool, at now: TimeInterval) {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmed.isEmpty, !isMeaningfulUtterance(trimmed) {
      if final {
        volatileRaw = ""
        volatileWords = []
      }
      return
    }
    if final {
      if !trimmed.isEmpty {
        if firstVoice == nil { markVoice(at: now) }
        finals.append(trimmed)
      }
      volatileRaw = ""
      volatileWords = []
      return
    }
    if !trimmed.isEmpty, trimmed != volatileRaw {
      markVoice(at: now)
      lastVoice = max(lastVoice, now)
      finalizingSince = nil
    }
    volatileRaw = trimmed
    let split = trimmed.split(whereSeparator: \.isWhitespace).map(String.init)
    var updated: [(word: String, since: TimeInterval)] = []
    updated.reserveCapacity(split.count)
    var prefixMatches = true
    for (index, word) in split.enumerated() {
      if prefixMatches, index < volatileWords.count,
        Self.normalizeWord(volatileWords[index].word) == Self.normalizeWord(word)
      {
        updated.append((word, volatileWords[index].since))
      } else {
        prefixMatches = false
        updated.append((word, now))
      }
    }
    volatileWords = updated
  }

  mutating func tick(at now: TimeInterval) -> Action? {
    let current = shown
    guard isMeaningfulUtterance(current) else { return nil }
    let quiet = now - lastVoice
    let hitCap = lastLoud.map { now - $0 >= Self.maxQuietCap } ?? false
    let hitEnd = quiet >= Self.endPause(after: current) || hitCap
    // A bare opener is kept, so it goes out together with what follows.
    if hitEnd, !VoiceIntent.actionable(current) { return nil }

    if let startedFinalize = finalizingSince {
      if volatileRaw.isEmpty || now - startedFinalize >= Self.finalizeTimeout {
        return emit(text: current, final: true, at: now)
      }
      return nil
    }

    if hitEnd {
      if !volatileRaw.isEmpty {
        finalizingSince = now
        return .finalize
      }
      return emit(text: current, final: true, at: now)
    }

    guard draftsSent < Self.maxDrafts else { return nil }
    let stable = stableText(at: now)
    guard !stable.isEmpty, Self.normalize(stable) != Self.normalize(lastSentText) else { return nil }
    let words = stable.split(whereSeparator: \.isWhitespace).map(String.init)

    if VoiceIntent.stopCount(stable) > VoiceIntent.stopCount(lastSentText) {
      return emit(text: stable, final: false, at: now)
    }

    if draftsSent == 0 {
      guard words.count >= Self.firstDraftMinWords, VoiceIntent.actionable(stable) else { return nil }
      return emit(text: stable, final: false, at: now)
    }

    guard let firstAt = lastDraftAt, now - firstAt >= Self.secondDraftMinGap else { return nil }
    let previousWords = lastSentText.split(whereSeparator: \.isWhitespace).count
    let gainedWords = words.count - previousWords
    guard gainedWords >= Self.secondDraftMinNewWords || (gainedWords > 0 && Self.endsAtClause(stable))
    else { return nil }
    return emit(text: stable, final: false, at: now)
  }

  mutating func flush(at now: TimeInterval) -> Action? {
    if let action = callStands(at: now) { return action }
    let current = shown
    guard isMeaningfulUtterance(current) else {
      reset()
      return nil
    }
    return emit(text: current, final: true, at: now)
  }

  private mutating func emit(text: String, final: Bool, at now: TimeInterval) -> Action {
    let id = currentId()
    rev += 1
    let isContinuation =
      rev > 1 && Self.normalize(text).hasPrefix(Self.normalize(lastSentText))
    let voiceEnd = quiet(at: now).map { now - $0 } ?? (lastVoice > 0 ? lastVoice : firstVoice)
    let start = firstVoice
    let end = start.flatMap { s in voiceEnd.map { max(s, $0) } }
    let utterance = Utterance(
      id: id,
      rev: rev,
      final: final,
      continuation: isContinuation,
      text: text,
      interrupt: (rev > 1 && !isContinuation)
        || VoiceIntent.stopCount(text) > VoiceIntent.stopCount(lastSentText),
      voiceStart: start,
      voiceEnd: end,
      otherAccount: isOthers)
    if final {
      reset()
      again = nil
    } else {
      draftsSent += 1
      lastDraftAt = now
      lastSentText = text
    }
    return .send(utterance)
  }

  private mutating func markVoice(at now: TimeInterval) {
    if firstVoice == nil || (shown.isEmpty && now - lastVoice > 2) { firstVoice = now }
  }

  private func stableText(at now: TimeInterval) -> String {
    var settled: [String] = finals
    for (index, entry) in volatileWords.enumerated() {
      let threshold = index == volatileWords.count - 1 ? Self.lastWordStableAfter : Self.wordStableAfter
      guard now - entry.since >= threshold else { break }
      settled.append(entry.word)
    }
    return settled.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
  }

  /// Unfinished words and fillers outrank punctuation because the recognizer puts periods at pauses.
  static func endPause(after words: String) -> TimeInterval {
    if VoiceEndpointer.fillers.contains(VoiceEndpointer.lastWord(words))
      || VoiceEndpointer.trailsOff(words)
    {
      return trailingPause
    }
    if VoiceEndpointer.finished(words) { return sentencePause }
    return defaultPause
  }

  private static func endsAtClause(_ words: String) -> Bool {
    words.hasSuffix(",") || clauseJoiners.contains(VoiceEndpointer.lastWord(words))
  }

  private static func normalizeWord(_ word: String) -> String {
    word.lowercased().trimmingCharacters(in: .punctuationCharacters)
  }

  private static func normalize(_ text: String) -> String {
    text.split(whereSeparator: \.isWhitespace).map { normalizeWord(String($0)) }.joined(separator: " ")
  }
}
