// Adapted from AppleTranscriptionImpl.swift in @react-native-ai/apple (MIT, Callstack).
import AVFoundation
import CoreMedia
import Foundation
import Speech

@available(iOS 26, macOS 26, *)
enum AppleSpeechEngine {
  enum Failure: LocalizedError {
    case unavailable
    case unsupportedLocale(String)
    case unknownAssetStatus

    var errorDescription: String? {
      switch self {
      case .unavailable: return "Speech transcription is not available."
      case .unsupportedLocale(let locale): return "Locale not supported: \(locale)"
      case .unknownAssetStatus: return "Unknown asset inventory status."
      }
    }
  }

  static var isAvailable: Bool { SpeechTranscriber.isAvailable }

  static func supportedLocales() async throws -> [String] {
    try requireAvailable()
    return await SpeechTranscriber.supportedLocales.map { $0.identifier(.bcp47) }
  }

  private static func requireAvailable() throws {
    guard isAvailable else {
      throw Failure.unavailable
    }
  }

  private static func makeTranscriber(for locale: Locale) -> SpeechTranscriber {
    let preset = SpeechTranscriber.Preset.timeIndexedTranscriptionWithAlternatives
    return SpeechTranscriber(
      locale: locale,
      transcriptionOptions: preset.transcriptionOptions,
      reportingOptions: preset.reportingOptions.subtracting([.alternativeTranscriptions]),
      attributeOptions: preset.attributeOptions
    )
  }

  static func prepare(_ identifier: String) async throws -> String {
    try requireAvailable()
    guard
      let locale = await SpeechTranscriber.supportedLocale(
        equivalentTo: Locale(identifier: identifier))
    else {
      throw Failure.unsupportedLocale(identifier)
    }
    let transcriber = makeTranscriber(for: locale)
    switch await AssetInventory.status(forModules: [transcriber]) {
    case .installed:
      break
    case .supported, .downloading:
      if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
        try await request.downloadAndInstall()
      }
    case .unsupported:
      throw Failure.unsupportedLocale(identifier)
    @unknown default:
      throw Failure.unknownAssetStatus
    }
    return locale.identifier(.bcp47)
  }

  struct Segment: Sendable {
    let text: String
    let startMs: Double
    let endMs: Double
  }

  static func transcribe(_ identifier: String, file: URL) async throws -> String {
    try await transcribeSegments(identifier, file: file, splitPhrases: false)
      .map(\.text).joined(separator: " ")
  }

  // One final result can span several annotated views. Split only where Speech provides
  // an actual word time, keeping untimed punctuation with the surrounding words.
  private static func phrases(_ text: AttributedString, range: CMTimeRange) -> [Segment] {
    var segments: [Segment] = []
    var start: Double?
    var end = 0.0
    var phrase = ""
    func appendPhrase() {
      let words = phrase.trimmingCharacters(in: .whitespacesAndNewlines)
      if !words.isEmpty {
        segments.append(Segment(
          text: words,
          startMs: ((start ?? range.start.seconds) * 1000).rounded(),
          endMs: ((start == nil ? range.end.seconds : end) * 1000).rounded()
        ))
      }
      phrase = ""
      start = nil
    }
    for run in text.runs {
      if let timing = run.audioTimeRange, timing.start.isNumeric, timing.end.isNumeric,
        timing.end > timing.start
      {
        let at = timing.start.seconds
        if let first = start, at - first >= 4 || at - end >= 0.8 {
          appendPhrase()
        }
        if start == nil { start = at }
        end = timing.end.seconds
      }
      phrase += String(text[run.range].characters)
    }
    appendPhrase()
    return segments
  }

  static func transcribeSegments(
    _ identifier: String, file: URL, splitPhrases: Bool = true
  ) async throws -> [Segment] {
    try requireAvailable()
    guard file.isFileURL else { throw CocoaError(.fileReadUnsupportedScheme) }
    let audioFile = try AVAudioFile(forReading: file)
    let transcriber = makeTranscriber(for: Locale(identifier: identifier))
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    let collector = Task { () throws -> [Segment] in
      var segments: [Segment] = []
      for try await result in transcriber.results where result.isFinal {
        if splitPhrases {
          segments.append(contentsOf: phrases(result.text, range: result.range))
          continue
        }
        let text = String(result.text.characters).trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { continue }
        segments.append(Segment(
          text: text,
          startMs: (result.range.start.seconds * 1000).rounded(),
          endMs: (result.range.end.seconds * 1000).rounded()
        ))
      }
      return segments
    }
    do {
      if let lastSampleTime = try await analyzer.analyzeSequence(from: audioFile) {
        try await analyzer.finalizeAndFinish(through: lastSampleTime)
      } else {
        await analyzer.cancelAndFinishNow()
      }
      return try await collector.value
    } catch {
      collector.cancel()
      await analyzer.cancelAndFinishNow()
      _ = try? await collector.value
      throw error
    }
  }

}
