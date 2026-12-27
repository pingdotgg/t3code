// Copied from apps/mobile/modules/t3-voice-transcription (adapted from @react-native-ai/apple, MIT, Callstack).
internal import AVFoundation
internal import Foundation
internal import Speech
internal import Synchronization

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

  private static func makeDictationTranscriber(for locale: Locale) -> DictationTranscriber {
    DictationTranscriber(locale: locale, preset: .longDictation)
  }

  // Locales `prepare` matched to DictationTranscriber, so `transcribe` runs that model without another lookup.
  private static let dictationLocales = Mutex<Set<String>>([])

  static func prepare(_ identifier: String) async throws -> String {
    try requireAvailable()
    let requested = Locale(identifier: identifier)
    if let locale = await SpeechTranscriber.supportedLocale(equivalentTo: requested),
      try await install(makeTranscriber(for: locale)) {
      let resolved = locale.identifier(.bcp47)
      dictationLocales.withLock { _ = $0.remove(resolved) }
      return resolved
    }
    #if os(iOS)
    if let locale = await DictationTranscriber.supportedLocale(equivalentTo: requested),
      try await install(makeDictationTranscriber(for: locale)) {
      let resolved = locale.identifier(.bcp47)
      dictationLocales.withLock { _ = $0.insert(resolved) }
      return resolved
    }
    #endif
    throw Failure.unsupportedLocale(identifier)
  }

  /// Returns false when this device has no model for the transcriber's locale.
  private static func install(_ transcriber: any SpeechModule) async throws -> Bool {
    switch await AssetInventory.status(forModules: [transcriber]) {
    case .installed:
      return true
    case .supported, .downloading:
      if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
        try await request.downloadAndInstall()
      }
      return true
    case .unsupported:
      return false
    @unknown default:
      throw Failure.unknownAssetStatus
    }
  }

  static func transcribe(_ identifier: String, file: URL) async throws -> String {
    try requireAvailable()
    guard file.isFileURL else { throw CocoaError(.fileReadUnsupportedScheme) }
    let audioFile = try AVAudioFile(forReading: file)
    let locale = Locale(identifier: identifier)
    if dictationLocales.withLock({ $0.contains(identifier) }) {
      return try await analyze(makeDictationTranscriber(for: locale), file: audioFile) { $0.text }
    }
    return try await analyze(makeTranscriber(for: locale), file: audioFile) { $0.text }
  }

  private static func analyze<M: SpeechModule>(
    _ transcriber: M, file audioFile: AVAudioFile,
    textOf: @escaping @Sendable (M.Result) -> AttributedString
  ) async throws -> String where M.Results.Element == M.Result {
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    let collector = Task { () throws -> [String] in
      var texts: [String] = []
      for try await result in transcriber.results where result.isFinal {
        let text = String(textOf(result).characters).trimmingCharacters(in: .whitespacesAndNewlines)
        if !text.isEmpty { texts.append(text) }
      }
      return texts
    }
    do {
      if let lastSampleTime = try await analyzer.analyzeSequence(from: audioFile) {
        try await analyzer.finalizeAndFinish(through: lastSampleTime)
      } else {
        await analyzer.cancelAndFinishNow()
      }
      return try await collector.value.joined(separator: " ")
    } catch {
      collector.cancel()
      await analyzer.cancelAndFinishNow()
      _ = try? await collector.value
      throw error
    }
  }

}
