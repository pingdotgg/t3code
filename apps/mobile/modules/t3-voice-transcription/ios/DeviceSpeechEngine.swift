import CTranscribe
import Foundation
import Synchronization

final class SpeechInferenceCancellation: Sendable {
  private let cancelled = Mutex(false)

  var isCancelled: Bool { cancelled.withLock { $0 } }

  func cancel() {
    cancelled.withLock { $0 = true }
  }

  func check() throws {
    if isCancelled { throw CancellationError() }
  }
}

enum DeviceSpeechEngine {
  struct Transcript: Sendable {
    let text: String
    let language: String?

    var payload: [String: String] {
      var result = ["text": text]
      result["language"] = language
      return result
    }
  }

  private struct Failure: Error {
    let status: transcribe_status
  }

  static func transcribe(file: URL, model: URL, cancellation: SpeechInferenceCancellation) throws
    -> Transcript
  {
    try cancellation.check()
    let samples = try VoiceRecordingPCM.float32(file: file, checkCancellation: cancellation.check)
    do {
      return try run(
        samples, model: model, backend: TRANSCRIBE_BACKEND_AUTO, cancellation: cancellation)
    } catch let error as Failure where error.status == TRANSCRIBE_ERR_BACKEND {
      return try run(
        samples, model: model, backend: TRANSCRIBE_BACKEND_CPU, cancellation: cancellation)
    }
  }

  private static func run(
    _ samples: [Float], model: URL, backend: transcribe_backend_request,
    cancellation: SpeechInferenceCancellation
  ) throws -> Transcript {
    try cancellation.check()

    var loadParameters = transcribe_model_load_params()
    transcribe_model_load_params_init(&loadParameters)
    loadParameters.backend = backend
    var opened: OpaquePointer?
    try check(transcribe_open(model.path, &loadParameters, nil, &opened))
    guard let session = opened else { throw CocoaError(.fileReadCorruptFile) }
    defer { transcribe_session_free(session) }
    try cancellation.check()

    // The run can call back on this pointer until it returns. Clear it before releasing the retain.
    let context = Unmanaged.passRetained(cancellation)
    transcribe_set_abort_callback(
      session,
      { data in
        guard let data else { return false }
        return Unmanaged<SpeechInferenceCancellation>.fromOpaque(data).takeUnretainedValue()
          .isCancelled
      }, context.toOpaque())
    defer {
      transcribe_set_abort_callback(session, nil, nil)
      context.release()
    }

    var capabilities = transcribe_capabilities()
    transcribe_capabilities_init(&capabilities)
    try check(transcribe_model_get_capabilities(transcribe_get_model(session), &capabilities))
    let hint = languageHint(capabilities)

    return try samples.withUnsafeBufferPointer { buffer in
      guard capabilities.max_audio_ms > 0 else {
        return try runChunk(buffer, session: session, hint: hint, cancellation: cancellation)
      }
      // The library can exhaust its output budget below the reported input limit.
      let maxMilliseconds = max(1, min(40_000, capabilities.max_audio_ms / 2))
      let maxSamples = Int(maxMilliseconds) * (VoiceRecordingPCM.sampleRate / 1000)
      return try runBounded(
        buffer, maxSamples: maxSamples, session: session, hint: hint, cancellation: cancellation)
    }
  }

  private static func runBounded(
    _ samples: UnsafeBufferPointer<Float>, maxSamples: Int, session: OpaquePointer, hint: String?,
    cancellation: SpeechInferenceCancellation
  ) throws -> Transcript {
    var transcripts: [Transcript] = []
    func decode(_ range: Range<Int>) throws {
      do {
        let chunk = UnsafeBufferPointer(rebasing: samples[range])
        transcripts.append(
          try runChunk(chunk, session: session, hint: hint, cancellation: cancellation))
      } catch let error as Failure
        where range.count > 2 * VoiceRecordingPCM.sampleRate
        && (error.status == TRANSCRIBE_ERR_INPUT_TOO_LONG
          || error.status == TRANSCRIBE_ERR_OUTPUT_TRUNCATED
          || error.status == TRANSCRIBE_ERR_OUTPUT_REPETITION)
      {
        let middle = range.lowerBound + range.count / 2
        let cut = quietCut(samples, after: range.lowerBound, before: middle)
        try decode(range.lowerBound..<cut)
        try decode(cut..<range.upperBound)
      }
    }

    var start = 0
    while samples.count - start > maxSamples {
      let remaining = samples.count - start
      let target =
        remaining - maxSamples < 2 * VoiceRecordingPCM.sampleRate
        ? start + min(maxSamples, remaining / 2)
        : start + maxSamples
      let cut = quietCut(samples, after: start, before: target)
      try decode(start..<cut)
      start = cut
    }
    try decode(start..<samples.count)
    if transcripts.count == 1 { return transcripts[0] }

    let spoken = transcripts.compactMap { part -> Transcript? in
      let text = part.text.trimmingCharacters(in: .whitespacesAndNewlines)
      return text.isEmpty ? nil : Transcript(text: text, language: part.language)
    }
    let language = spoken.compactMap(\.language).first ?? hint
    let baseLanguage = language?.lowercased().split(whereSeparator: { $0 == "-" || $0 == "_" })
      .first
    let spacelessLanguages: Set<Substring> = ["ja", "zh", "cmn", "yue", "th", "lo", "km", "my"]
    let isSpaceless = baseLanguage.map(spacelessLanguages.contains) == true
    var text = spoken.first?.text ?? ""
    for part in spoken.dropFirst() {
      if !isSpaceless || (text.last?.isASCII == true && part.text.first?.isASCII == true) {
        text += " "
      }
      text += part.text
    }
    return Transcript(text: text, language: language)
  }

  private static func quietCut(
    _ samples: UnsafeBufferPointer<Float>, after start: Int, before end: Int
  )
    -> Int
  {
    let rate = VoiceRecordingPCM.sampleRate
    let window = rate / 10
    let searchStart = end - min(2 * rate, (end - start) / 4)
    var bestCut = end
    var leastEnergy = Float.infinity
    for upper in stride(from: end, through: searchStart + window, by: -window) {
      let lower = upper - window
      let energy = samples[lower..<upper].reduce(Float.zero) { $0 + $1 * $1 }
      if energy < leastEnergy {
        leastEnergy = energy
        bestCut = lower + window / 2
      }
    }
    return bestCut
  }

  private static func runChunk(
    _ samples: UnsafeBufferPointer<Float>, session: OpaquePointer, hint: String?,
    cancellation: SpeechInferenceCancellation
  ) throws -> Transcript {
    try cancellation.check()
    var parameters = transcribe_run_params()
    transcribe_run_params_init(&parameters)
    parameters.timestamps = TRANSCRIBE_TIMESTAMPS_NONE
    let status: transcribe_status
    if let hint {
      status = hint.withCString { value in
        parameters.language = value
        return transcribe_run(session, samples.baseAddress, Int32(samples.count), &parameters)
      }
    } else {
      status = transcribe_run(session, samples.baseAddress, Int32(samples.count), &parameters)
    }
    try cancellation.check()
    try check(status)
    guard !transcribe_was_truncated(session) else { throw CocoaError(.fileReadTooLarge) }
    let language = transcribe_detected_language(session).flatMap { code in
      let language = String(cString: code)
      return language.isEmpty ? nil : language
    }
    return Transcript(
      text: transcribe_full_text(session).map { String(cString: $0) } ?? "",
      language: language ?? hint)
  }

  private static func languageHint(_ capabilities: transcribe_capabilities) -> String? {
    guard !capabilities.supports_language_detect, let languages = capabilities.languages else {
      return nil
    }
    let codes = (0..<Int(capabilities.n_languages)).compactMap {
      languages[$0].map { String(cString: $0) }
    }
    for preferred in Locale.preferredLanguages + ["en"] {
      let tag = preferred.lowercased().replacingOccurrences(of: "_", with: "-")
      if let exact = codes.first(where: { $0.lowercased() == tag }) { return exact }
      let base = tag.split(separator: "-").first
      if let match = codes.first(where: { $0.lowercased().split(separator: "-").first == base }) {
        return match
      }
    }
    return codes.first
  }

  private static func check(_ status: transcribe_status) throws {
    guard status == TRANSCRIBE_OK else {
      throw Failure(status: status)
    }
  }
}
