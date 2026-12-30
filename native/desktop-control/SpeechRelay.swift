import AVFoundation
import Foundation
import Speech

/// Apple's recognizer, fed with audio. Asked to finish in a pause, it often loses or garbles what is
/// said next, so another one can take over there while it finishes its own audio.
final class SpeechRelay {
  private struct Runner {
    let transcriber: SpeechTranscriber
    let analyzer: SpeechAnalyzer
    let audio: AsyncStream<AnalyzerInput>
    let input: AsyncStream<AnalyzerInput>.Continuation

    init(_ transcriber: SpeechTranscriber) {
      self.transcriber = transcriber
      analyzer = SpeechAnalyzer(modules: [transcriber])
      (audio, input) = AsyncStream<AnalyzerInput>.makeStream()
    }
  }

  private let transcriber: () -> SpeechTranscriber
  /// The words, and which of the recognizers they are from. Off the main thread.
  private let onWords: (SpeechTranscriber.Result, Int) -> Void
  private let onFailure: (Error) -> Void
  private let lock = NSLock()
  /// Nil from a hand-over until there is audio: without any, Apple's never ends.
  private var runner: Runner?
  private var part = 0
  private var reading: Task<Void, Never>?

  init(
    _ transcriber: @escaping () -> SpeechTranscriber,
    onWords: @escaping (SpeechTranscriber.Result, Int) -> Void,
    onFailure: @escaping (Error) -> Void
  ) {
    self.transcriber = transcriber
    self.onWords = onWords
    self.onFailure = onFailure
    runner = Runner(transcriber())
  }

  func start() {
    lock.withLock { runner.map { read($0, part) } }
  }

  func hear(_ audio: AnalyzerInput) {
    lock.withLock {
      let hears = runner ?? Runner(transcriber())
      hears.input.yield(audio)
      if runner == nil { read(hears, part) }
      runner = hears
    }
  }

  /// Another recognizer hears from here on. Returns which one it is.
  func handOver() -> Int {
    let (last, part) = lock.withLock {
      defer { runner = nil }
      if runner != nil { self.part += 1 }
      return (runner, self.part)
    }
    if let last {
      last.input.finish()
      Task { try? await last.analyzer.finalizeAndFinishThroughEndOfInput() }
    }
    return part
  }

  /// Makes what it has heard up to here final.
  func finalize(through end: CMTime?) {
    let analyzer = lock.withLock { runner?.analyzer }
    Task { try? await analyzer?.finalize(through: end) }
  }

  func close() {
    lock.withLock { runner }?.input.finish()
  }

  /// After `close`: returns once every word it heard is out. One that was relieved was asked before.
  func end() async {
    let (last, reading) = lock.withLock { (runner, self.reading) }
    try? await last?.analyzer.finalizeAndFinishThroughEndOfInput()
    await reading?.value
  }

  private func read(_ runner: Runner, _ part: Int) {
    reading = Task { [onWords, onFailure] in
      do {
        try await runner.analyzer.start(inputSequence: runner.audio)
        for try await result in runner.transcriber.results { onWords(result, part) }
      } catch {
        onFailure(error)
      }
    }
  }
}

/// Puts the words of recognizers that relieve each other in order. One that was relieved has a moment
/// to make its last words final; then they count as they are.
struct SpeechParts {
  struct Words: Equatable {
    let text: String
    let final: Bool
    let otherAccount: Bool
  }

  /// Whose words count, and those of them that can still change.
  private var part = 0
  private var open: Words?
  /// The one that hears now.
  var newest = 0

  mutating func heard(_ words: Words, from part: Int) -> [Words] {
    guard part >= self.part else { return [] }
    var last: Words?
    if part > self.part, let open {
      last = Words(text: open.text, final: true, otherAccount: open.otherAccount)
    }
    self.part = part
    open = words.final || words.text.isEmpty ? nil : words
    return [last, words].compactMap { $0 }
  }

  /// The words so far went out as they were.
  mutating func sent() {
    if open != nil, part < newest { part += 1 }
    open = nil
  }
}
