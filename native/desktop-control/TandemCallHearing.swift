import Foundation

/// What the cluster call has heard, as utterances the session can take, and where in its audio their
/// words are, so that hearing on this Mac can go on from there. The desktop app's own copy is
/// packages/client-runtime/src/tandemCallHearing.ts. Held in memory only.
struct TandemCallWords {
  struct Utterance: Equatable {
    let id: String
    /// All of it so far; empty when the call took it back.
    let text: String
    /// How many of its words can no longer change.
    let settled: Int
    let final: Bool
  }

  /// Where hearing goes on when the call ends.
  struct Rest: Equatable {
    /// What was being said, if anything.
    let unfinished: Utterance?
    /// The audio from `fromMs` on holds all of it. Otherwise the call's words have to stand.
    let isHeardAgain: Bool
    let fromMs: Int
  }

  /// The least there has to be between two words, by the call's times, to go on in between. Below it
  /// the two mostly turn out to touch. Measured on the cluster, as is how early it can say a word ended.
  private static let gapMs = 240
  private static let endsEarlyMs = 400

  private struct Word {
    let text: String
    /// Where it is in the call's audio, if the call said.
    let at: (startMs: Int, endMs: Int)?
  }

  private struct Span {
    let id: String
    let start: Int
    /// Where it ended, once every word of it was settled.
    var end: Int?
  }

  private let callId: String
  private var words: [Word] = []
  private var settled = 0
  private var spans: [Span] = []
  private var count = 0
  private var audioMs = 0

  init(callId: String) { self.callId = callId }

  /// `starts` and `ends` have a time for every word of `added` and then `tail`, or none count. Neither
  /// do they when they go backwards, nor does one past `audioMs`.
  mutating func take(
    keep: Int, settled added: [String], tail: [String], audioMs: Int, starts: [Double] = [],
    ends: [Double] = []
  ) -> [Utterance] {
    let before = words
    let kept = min(keep, words.count)
    let new = added + tail
    let last = before.prefix(kept).last { $0.at != nil }?.at ?? (0, 0)
    let isTimed =
      starts.count == new.count && ends.count == new.count
      && zip([Double(last.startMs)] + starts, starts).allSatisfy(<=)
      && zip([Double(last.endMs)] + ends, ends).allSatisfy(<=) && zip(starts, ends).allSatisfy(<=)
    words =
      before.prefix(kept)
      + new.enumerated().map { at, text in
        let isHeard = isTimed && ends[at] <= Double(audioMs)
        return Word(text: text, at: isHeard ? (Int(starts[at]), Int(ends[at])) : nil)
      }
    settled = kept + added.count
    self.audioMs = audioMs
    let same = zip(before, words).prefix { $0.text == $1.text }.count

    var changed: [Utterance] = []
    while let last = spans.last, spans.count > 1, last.start > same || last.start >= words.count {
      changed.append(Utterance(id: last.id, text: "", settled: 0, final: true))
      spans.removeLast()
    }
    if let last = spans.last, let end = last.end {
      if same < end {
        spans[spans.count - 1].end = nil
      } else if words.count > end {
        begin(at: end)
      } else {
        return changed
      }
    } else if spans.isEmpty {
      guard !words.isEmpty else { return changed }
      begin(at: 0)
    }
    guard let last = spans.last else { return changed }
    let final = tail.isEmpty && words.count > last.start
    if final { spans[spans.count - 1].end = words.count }
    changed.append(utterance(last, final: final))
    return changed
  }

  /// Nothing before this has to be heard again.
  var finishedMs: Int {
    spans.last { $0.end != nil }?.end.flatMap { words[$0 - 1].at?.endMs } ?? 0
  }

  /// In audio that is kept from `keptMs` on. A finished utterance is never heard again. An unfinished
  /// one is when the call's times show a gap before its first word, so that all of it is heard. That
  /// word has to be settled, as its time still moves until then.
  func rest(keptMs: Int) -> Rest {
    let untoldMs = words.last.map { $0.at?.endMs ?? audioMs } ?? 0
    guard let last = spans.last, last.end == nil, last.start < words.count else {
      return Rest(unfinished: nil, isHeardAgain: false, fromMs: untoldMs)
    }
    let from = gap(before: last.start, keptMs: keptMs)
    return Rest(
      unfinished: utterance(last, final: true), isHeardAgain: from != nil, fromMs: from ?? untoldMs)
  }

  /// The call ended, so the Mac hears from here on. What was being said is `again` for it to hear, or
  /// `stands` as the call told it.
  func leave(_ audio: TandemCallAudio, listening: Bool) -> (stands: Utterance?, again: Utterance?) {
    let rest = rest(keptMs: audio.keptFromMs)
    if !audio.isHeld, !listening { audio.forget() }
    audio.settled(throughMs: rest.fromMs)
    audio.toLocal()
    return rest.isHeardAgain && listening ? (nil, rest.unfinished) : (rest.unfinished, nil)
  }

  private func gap(before start: Int, keptMs: Int) -> Int? {
    if start == 0, keptMs == 0 { return 0 }
    guard start < settled, let ended = start == 0 ? 0 : words[start - 1].at?.endMs,
      let begins = words[start].at?.startMs
    else { return nil }
    let from = max(ended, keptMs)
    let gap = begins - from
    return gap < Self.gapMs ? nil : from + min(gap / 2, Self.endsEarlyMs)
  }

  private func utterance(_ span: Span, final: Bool) -> Utterance {
    Utterance(
      id: span.id, text: words.dropFirst(span.start).map(\.text).joined(separator: " "),
      settled: max(0, settled - span.start), final: final)
  }

  private mutating func begin(at start: Int) {
    count += 1
    spans.append(Span(id: "\(callId):\(count)", start: start, end: nil))
    // A re-read reaches back a few utterances at most.
    if spans.count > 8 { spans.removeFirst() }
  }
}

/// The Mac hears again the audio that a call left. Until it has heard all of it its words are not sent:
/// one that came late would be a new command. Seconds in the audio the recognizer was given.
struct TandemCatchUp {
  /// All the recognizer was given so far, and where in it the audio that the call left ends.
  typealias Given = (all: TimeInterval, replayEnd: TimeInterval?)

  private(set) var isOn = false
  /// How far its words go, and how far they can no longer change.
  private var heard: TimeInterval = 0
  private var final: TimeInterval = 0
  /// The earliest the first of its words can start, and how far they went.
  private var began: (from: TimeInterval, through: TimeInterval)?

  /// `start`: when the audio to hear again was made, if there is any. `again`: what the call had shown
  /// of it.
  mutating func begin(
    from start: TimeInterval?, again: TandemCallWords.Utterance?, listening: Bool,
    in endpointer: inout RealtimeVoiceEndpointer, at now: TimeInterval
  ) -> RealtimeVoiceEndpointer.Action? {
    if let start { endpointer.hearsAgain(from: start) }
    if let again { endpointer.resume(again.id, shown: again.text, at: now) }
    // Without, the microphone went off just then.
    guard start != nil, listening else { return endpointer.callStands(at: now) }
    isOn = true
    return nil
  }

  mutating func result(
    from start: TimeInterval, through end: TimeInterval, final isFinal: Bool, isSpeech: Bool, given: Given
  ) {
    heard = end
    if isFinal { final = end }
    if isOn, isSpeech, given.replayEnd != nil { began = began ?? (start, end) }
  }

  /// `quiet`: how long ago a voice was last heard, which quiet speech is not. `isOpen`: what is shown
  /// can still change.
  /// It is never asked to finish: Apple's recognizer then often loses what is said next.
  func isDone(given: Given, quiet: TimeInterval, isOpen: Bool) -> Bool {
    guard let replayEnd = given.replayEnd else { return false }
    if !isOpen, final >= given.all - quiet { return true }
    return heard >= replayEnd + 1 || given.all >= replayEnd + 3
  }

  mutating func end(
    given: Given, in endpointer: inout RealtimeVoiceEndpointer, at now: TimeInterval
  ) -> RealtimeVoiceEndpointer.Action? {
    var newFrom: TimeInterval?
    // Words mostly come within a second of audio, so before these nothing was heard in what the call left.
    if let began, let replayEnd = given.replayEnd,
      began.from >= replayEnd || began.through >= replayEnd + 1
    {
      newFrom = now - (given.all - began.through)
    }
    stop()
    return endpointer.heardAgain(at: now, newFrom: newFrom)
  }

  mutating func stop() {
    isOn = false
    began = nil
  }
}

/// Which of the audio the Mac was given to hear is from before the TruSphere account last changed, by
/// its position: words come late, and a call's audio can be heard again after it.
struct OtherAccountAudio {
  private var end: Int64 = 0
  private var replayComes = false

  mutating func changed(at position: Int64) {
    end = position
    replayComes = true
  }

  /// The Mac was given what a call that ended had left.
  mutating func replayed(through position: Int64) {
    if replayComes { end = position }
    replayComes = false
  }

  /// The new account's call has the microphone.
  mutating func joined() { replayComes = false }

  func holds(_ position: Int64) -> Bool { position < end }
}

/// Where the microphone's audio goes, and the part of it that no finished utterance covers. The
/// microphone's thread asks for every buffer, so nothing is lost or heard twice when it changes.
final class TandemCallAudio {
  enum Route {
    /// Heard on this Mac.
    case local
    /// Kept until it is known who hears it: the first second of a key press, or a call being joined.
    case held
    case call
  }

  enum Taken: Equatable {
    case taken
    /// Hear this audio on the Mac first, then the buffer itself.
    case local(replay: Data)
  }

  static let bytesPerMs = 32
  /// While nothing is finished there is no word to move the start of what is kept.
  private static let mostKeptMs = 30_000

  private let lock = NSLock()
  private let now: () -> TimeInterval
  /// When each buffer came, by where it ends in the call's audio. The microphone closes in between.
  private var heard: [(end: Int, at: TimeInterval)] = []
  private var route = Route.local
  private var kept = Data()
  /// How much audio the call was sent before `kept` begins.
  private var before = 0
  private var sent = 0
  private var replay = Data()
  private var send: ((Data) -> Void)?
  private var replayFrom: TimeInterval?

  /// Where in the call's audio the part that is kept begins.
  var keptFromMs: Int { lock.withLock { before / Self.bytesPerMs } }
  var goesToCall: Bool { lock.withLock { route == .call } }
  var isHeld: Bool { lock.withLock { route == .held } }

  init(now: @escaping () -> TimeInterval = { ProcessInfo.processInfo.systemUptime }) {
    self.now = now
  }

  /// How long ago the call's audio up to `ms` was heard, also when the microphone closed since.
  func quietMs(after ms: Int) -> Int {
    lock.withLock {
      let end = ms * Self.bytesPerMs
      guard let buffer = heard.first(where: { $0.end >= end }) ?? heard.last else { return 0 }
      return max(0, buffer.end - end) / Self.bytesPerMs + Int(((now() - buffer.at) * 1000).rounded())
    }
  }

  /// 16 kHz mono PCM.
  func hears(_ pcm: Data) -> Taken {
    lock.withLock {
      switch route {
      case .local:
        defer { replay = Data() }
        return .local(replay: replay)
      case .held:
        keep(pcm)
      case .call:
        keep(pcm)
        sent += pcm.count
        send?(pcm)
      }
      let most = Self.mostKeptMs * Self.bytesPerMs
      if kept.count > most { drop(kept.count - most) }
      return .taken
    }
  }

  func hold() {
    lock.withLock {
      route = .held
      kept = Data()
      before = sent
      heard.removeAll { $0.end > sent }
      replay = Data()
      replayFrom = nil
    }
  }

  /// The call hears from here on, and first whatever was held for it. `fresh`: a new connection,
  /// whose audio starts at zero.
  func toCall(fresh: Bool, send: @escaping (Data) -> Void) {
    lock.withLock {
      if route != .held { kept = Data() }
      let held = kept.isEmpty ? [] : heard.filter { $0.end > before }
      heard = fresh ? [] : heard.filter { $0.end <= sent }
      if fresh { sent = 0 }
      heard += held.map { ($0.end - before + sent, $0.at) }
      before = sent
      self.send = send
      route = .call
      guard !kept.isEmpty else { return }
      sent += kept.count
      send(kept)
    }
  }

  /// Everything up to here is in words that are not heard again.
  func settled(throughMs ms: Int) {
    lock.withLock {
      if route == .call { drop(ms * Self.bytesPerMs - before) }
    }
  }

  /// The Mac hears from here on, and first what the call left.
  func toLocal() {
    lock.withLock {
      if route != .local {
        replay = kept
        replayFrom = kept.isEmpty ? nil : heard.first { $0.end > before }?.at
      }
      kept = Data()
      route = .local
      send = nil
    }
  }

  /// Since when the Mac has to hear again, asked once after each call.
  func takeReplayStart() -> TimeInterval? {
    lock.withLock {
      defer { replayFrom = nil }
      return replayFrom
    }
  }

  /// What is left to hear on the Mac, when no more buffers are coming.
  func takeReplay() -> Data {
    lock.withLock {
      defer { replay = Data() }
      return replay
    }
  }

  /// What was said so far is nobody's to hear.
  func forget() {
    lock.withLock {
      kept = Data()
      before = sent
      heard.removeAll { $0.end > sent }
      replay = Data()
      replayFrom = nil
    }
  }

  private func keep(_ pcm: Data) {
    kept.append(pcm)
    heard.append((before + kept.count, now()))
    // Minutes of them, while words come within seconds.
    if heard.count > 8_000 { heard.removeFirst(4_000) }
  }

  private func drop(_ bytes: Int) {
    let bytes = min(max(0, bytes), kept.count) / 2 * 2
    kept = Data(kept.dropFirst(bytes))
    before += bytes
  }
}
