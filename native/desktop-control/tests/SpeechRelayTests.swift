import AVFoundation
import Foundation
import Speech

func checkSpeechParts() {
  typealias Words = SpeechParts.Words
  func open(_ text: String, others: Bool = false) -> Words {
    Words(text: text, final: false, otherAccount: others)
  }
  func final(_ text: String, others: Bool = false) -> Words {
    Words(text: text, final: true, otherAccount: others)
  }

  var parts = SpeechParts()
  _ = parts.heard(open("pay $2250"), from: 0)
  parts.newest = 1
  let last = parts.heard(final("Pay $250."), from: 0)
  parts.sent()
  check(
    last == [final("Pay $250.")] && parts.heard(open("no"), from: 1) == [open("no")],
    "the last words of a recognizer that was relieved come before the next one's")

  parts = SpeechParts()
  _ = parts.heard(open("pay it", others: true), from: 0)
  parts.newest = 1
  parts.sent()
  check(
    parts.heard(final("Pay it."), from: 0) == [] && parts.heard(open("no"), from: 1) == [open("no")],
    "words that went out before they were final are not told again")

  parts = SpeechParts()
  _ = parts.heard(open("pay it", others: true), from: 0)
  parts.newest = 1
  check(
    parts.heard(open("no"), from: 1) == [final("pay it", others: true), open("no")]
      && parts.heard(final("Pay it."), from: 0) == [],
    "words of a recognizer that never answers count as they are, and stay their account's")

  parts = SpeechParts()
  _ = parts.heard(open("pay it"), from: 0)
  parts.newest = 2
  parts.sent()
  check(
    parts.heard(final("No."), from: 1) == [final("No.")]
      && parts.heard(open("yes"), from: 2) == [open("yes")],
    "what a recognizer heard that was itself relieved at once is kept")
}

/// Apple's own recognizer hears two sentences of the system's voice, without a microphone or sound.
func checkSpeechRelay() async throws {
  func transcriber() -> SpeechTranscriber {
    SpeechTranscriber(
      locale: Locale(identifier: "en-US"), transcriptionOptions: [],
      reportingOptions: [.volatileResults, .fastResults], attributeOptions: [])
  }
  guard SpeechTranscriber.isAvailable,
    await AssetInventory.status(forModules: [transcriber()]) == .installed
  else { return print("skipped - this Mac's speech recognizer is not installed") }

  func say(_ text: String) throws -> [Int16] {
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID()).wav")
    defer { try? FileManager.default.removeItem(at: url) }
    let voice = Process()
    voice.executableURL = URL(fileURLWithPath: "/usr/bin/say")
    voice.arguments = ["-o", url.path, "--data-format=LEI16@16000", text]
    try voice.run()
    voice.waitUntilExit()
    let file = try AVAudioFile(forReading: url, commonFormat: .pcmFormatInt16, interleaved: true)
    let audio = AVAudioPCMBuffer(
      pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length))!
    try file.read(into: audio)
    return Array(UnsafeBufferPointer(start: audio.int16ChannelData![0], count: Int(audio.frameLength)))
  }
  func quiet(_ ms: Int) -> [Int16] { (0..<(ms * 16)).map { _ in Int16.random(in: -20...20) } }

  let lock = NSLock()
  var texts: [Int: String] = [:]
  var failures: [Error] = []
  func relay(firstWaitsForSound: Bool = true) -> SpeechRelay {
    SpeechRelay(
      transcriber, firstWaitsForSound: firstWaitsForSound,
      onWords: { result, part in
        if result.isFinal { lock.withLock { texts[part, default: ""] += String(result.text.characters) } }
      },
      onFailure: { error in lock.withLock { failures.append(error) } })
  }
  let format = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true)!
  var fed = 0
  func hear(_ samples: [Int16], by relay: SpeechRelay, paced: Bool = true) async throws {
    for from in stride(from: 0, to: samples.count, by: 640) {
      let piece = samples[from..<min(from + 640, samples.count)]
      let audio = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 640)!
      audio.frameLength = AVAudioFrameCount(piece.count)
      for (at, sample) in piece.enumerated() { audio.int16ChannelData![0][at] = sample }
      relay.hear(
        AnalyzerInput(buffer: audio, bufferStartTime: CMTime(value: Int64(fed), timescale: 16_000)))
      fed += piece.count
      if paced { try await Task.sleep(for: .milliseconds(40)) }
    }
  }
  func ends(_ relay: SpeechRelay) async -> Bool {
    await withCheckedContinuation { done in
      var waiting: CheckedContinuation<Bool, Never>? = done
      func end(_ ended: Bool) {
        lock.withLock {
          waiting?.resume(returning: ended)
          waiting = nil
        }
      }
      Task {
        await relay.end()
        end(true)
      }
      Task {
        try? await Task.sleep(for: .seconds(5))
        end(false)
      }
    }
  }
  func said(_ part: Int) -> String {
    lock.withLock { texts[part, default: ""] }.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
  }

  let unheard = relay()
  unheard.close()
  check(await ends(unheard), "a recognizer that was stopped before it got any sound ends")

  let first = try say("Open the spreadsheet."), second = try say("Then email Sam about the order.")
  let two = relay()
  try await hear(quiet(400) + first + quiet(600), by: two)
  // Twice at once, with no audio in between.
  _ = two.handOver()
  let newest = two.handOver()
  try await hear(quiet(200) + second + quiet(200), by: two)
  _ = two.handOver()
  two.close()
  try await hear(second, by: two)
  check(await ends(two), "audio that comes after the microphone was closed starts nothing")
  check(
    said(0) == "open the spreadsheet." && said(newest) == "then email sam about the order.",
    "a sentence right after a pause is heard whole when another recognizer takes over: \(texts)")

  // Such faint hiss alone is "Yeah." to a new recognizer.
  let hiss = (0..<(3_000 * 16)).map { _ in Int16.random(in: -5...5) }
  let silent = relay()
  fed = 0
  texts = [:]
  try await hear(hiss, by: silent)
  silent.close()
  check(await ends(silent) && said(0).isEmpty, "a silent room is no words: \(said(0))")
  let pausing = relay()
  fed = 0
  try await hear(first + quiet(600), by: pausing)
  let hisses = pausing.handOver()
  try await hear(hiss, by: pausing)
  pausing.close()
  check(await ends(pausing) && said(hisses).isEmpty, "nor is one after a pause: \(said(hisses))")

  check(failures.isEmpty, "the recognizers go on: \(failures)")
  // Audio from before what it has heard is an error to Apple's.
  func fails(relieved: Bool) async throws -> Bool {
    failures = []
    let failing = relay()
    fed = 16_000
    try await hear(first, by: failing)
    fed = 0
    try await hear(Array(first.prefix(640)), by: failing, paced: false)
    if relieved { _ = failing.handOver() }
    fed = 160_000
    try await hear(second, by: failing)
    failing.close()
    _ = await ends(failing)
    return !failures.isEmpty
  }
  let relieved = try await fails(relieved: true), current = try await fails(relieved: false)
  check(!relieved && current, "only the error of the recognizer that hears ends listening: \(relieved), \(current)")
}
