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
  private let firstWaitsForSound: Bool
  /// The words, the earliest they can start in the audio, and which of the recognizers they are from. Off the
  /// main thread.
  private let onWords: (SpeechTranscriber.Result, CMTime, Int) -> Void
  private let onFailure: (Error) -> Void
  private let lock = NSLock()
  /// Nil until there is audio for it: without any, Apple's never ends.
  private var runner: Runner?
  private var part = 0
  private var reading: Task<Void, Never>?
  private var isClosed = false
  /// What came without any sound in it, before there is a recognizer.
  private var silence: [AnalyzerInput] = []

  init(
    _ transcriber: @escaping () -> SpeechTranscriber,
    firstWaitsForSound: Bool,
    onWords: @escaping (SpeechTranscriber.Result, CMTime, Int) -> Void,
    onFailure: @escaping (Error) -> Void
  ) {
    self.transcriber = transcriber
    self.firstWaitsForSound = firstWaitsForSound
    self.onWords = onWords
    self.onFailure = onFailure
  }

  func hear(_ audio: AnalyzerInput) {
    lock.withLock {
      if isClosed { return }
      if let runner {
        runner.input.yield(audio)
        return
      }
      // Alone with the faint hiss of a silent room, a new recognizer hears "Yeah.".
      if part > 0 || firstWaitsForSound, !hasSound(audio.buffer) { return keep(audio) }
      let hears = Runner(transcriber())
      runner = hears
      if let still = stillness(before: silence) { hears.input.yield(still) }
      for one in silence { hears.input.yield(one) }
      hears.input.yield(audio)
      read(hears, part, from: audio.bufferStartTime ?? .zero)
      silence = []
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
    lock.withLock {
      isClosed = true
      runner?.input.finish()
    }
  }

  /// After `close`: returns once every word it heard is out. One that was relieved was asked before.
  func end() async {
    let (last, reading) = lock.withLock { (runner, self.reading) }
    try? await last?.analyzer.finalizeAndFinishThroughEndOfInput()
    await reading?.value
  }

  /// `begin`: where the sound is that it was started for. No word is from before that, but Apple's
  /// says they start with all it was given, even the stillness.
  private func read(_ runner: Runner, _ part: Int, from begin: CMTime) {
    reading = Task { [onWords, onFailure] in
      do {
        try await runner.analyzer.start(inputSequence: runner.audio)
        for try await result in runner.transcriber.results {
          onWords(result, max(result.range.start, begin), part)
        }
      } catch is CancellationError {
      } catch {
        // One that was relieved ends no listening.
        if lock.withLock({ part == self.part }) { onFailure(error) }
      }
    }
  }

  /// The start of a word can be too faint to be a sound, so the last half second goes along.
  private func keep(_ audio: AnalyzerInput) {
    silence.append(audio)
    while silence.dropFirst().reduce(0, { $0 + seconds(of: $1.buffer) }) >= 0.5 { silence.removeFirst() }
  }
}

/// Apple's recognizer gives words once a second, counted from its own start. After half a second of
/// silence the first time comes too early for a word, so stillness makes it 1.2 s: longer real silence
/// would be heard as "Yeah.".
private func stillness(before silence: [AnalyzerInput]) -> AnalyzerInput? {
  guard let first = silence.first, let start = first.bufferStartTime else { return nil }
  let format = first.buffer.format
  let missing = 1.2 - silence.reduce(0) { $0 + seconds(of: $1.buffer) }
  let count = AVAudioFrameCount(max(0, missing) * format.sampleRate)
  guard count > 0, let still = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: count) else { return nil }
  still.frameLength = count
  for one in UnsafeMutableAudioBufferListPointer(still.mutableAudioBufferList) {
    if let data = one.mData { memset(data, 0, Int(one.mDataByteSize)) }
  }
  let length = CMTime(value: Int64(count), timescale: CMTimeScale(format.sampleRate))
  return AnalyzerInput(buffer: still, bufferStartTime: start - length)
}

/// Whether there is more in it than the hiss of a silent room, 64 dB below full. Speech 40 dB quieter
/// than usual still is.
func hasSound(_ audio: AVAudioPCMBuffer) -> Bool {
  // In pieces of 40 ms, because one buffer can be all that a call left.
  let count = Int(audio.frameLength), piece = max(1, Int(audio.format.sampleRate * 0.04))
  func isLoud(_ sample: (Int) -> Double) -> Bool {
    stride(from: 0, to: count, by: piece).contains { from in
      let to = min(from + piece, count)
      return (from..<to).reduce(0) { $0 + sample($1) * sample($1) } / Double(to - from) > 0.0006 * 0.0006
    }
  }
  if let samples = audio.int16ChannelData?[0] { return isLoud { Double(samples[$0]) / 32_768 } }
  if let samples = audio.floatChannelData?[0] { return isLoud { Double(samples[$0]) } }
  return true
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
