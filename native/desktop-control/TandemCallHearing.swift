import Foundation

/// What the cluster call has heard, as utterances the session can take, and where in the audio its
/// settled words end, so that hearing on this Mac can go on from there. Held in memory only.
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
    /// The utterance being said, or nil between two of them.
    let id: String?
    /// Its words that stand; the audio after `fromMs` holds the ones after these.
    let stands: String
    /// How many words after `stands` the call had shown.
    let pending: Int
    let fromMs: Int
  }

  private struct Span {
    let id: String
    let start: Int
    /// Where it ended, once every word of it was settled.
    var end: Int?
  }

  private let callId: String
  private var words: [String] = []
  private var settled = 0
  private var spans: [Span] = []
  private var count = 0
  /// How many words the call had at a moment, and where in the audio the last of them ended.
  private var marks: [(words: Int, ms: Int)] = []
  /// The newest mark that settled words reached. The audio before it is no longer kept.
  private var passed = (words: 0, ms: 0)

  init(callId: String) { self.callId = callId }

  mutating func take(keep: Int, settled added: [String], tail: [String], audioMs: Int) -> [Utterance] {
    let before = words
    let kept = min(keep, words.count)
    words = Array(words.prefix(kept)) + added + tail
    settled = kept + added.count
    let same = zip(before, words).prefix { $0 == $1 }.count
    marks.removeAll { $0.words > same }
    marks.append((words.count, audioMs))
    if let last = marks.lastIndex(where: { $0.words <= settled }) {
      passed = marks[last]
      marks.removeFirst(last + 1)
    }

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
    changed.append(
      Utterance(
        id: last.id, text: words[min(last.start, words.count)...].joined(separator: " "),
        settled: max(0, settled - last.start), final: final))
    return changed
  }

  var rest: Rest {
    guard let last = spans.last, last.end == nil, last.start <= words.count else {
      return Rest(id: nil, stands: "", pending: 0, fromMs: passed.ms)
    }
    let stands = max(min(passed.words, words.count), last.start)
    return Rest(
      id: last.id, stands: words[last.start..<stands].joined(separator: " "),
      pending: words.count - stands, fromMs: passed.ms)
  }

  private mutating func begin(at start: Int) {
    count += 1
    spans.append(Span(id: "\(callId):\(count)", start: start, end: nil))
    // A re-read reaches back a few utterances at most.
    if spans.count > 8 { spans.removeFirst() }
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

/// Where the microphone's audio goes, and the part of it that no settled word covers yet. The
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
  /// While nobody speaks there is no word to move the start of what is kept.
  private static let keptWhileQuietMs = 30_000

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

  /// When the audio the Mac last had to hear again was first heard.
  var replayedFrom: TimeInterval? { lock.withLock { replayFrom } }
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
      let most = Self.keptWhileQuietMs * Self.bytesPerMs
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

  /// Everything up to here is in settled words.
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
