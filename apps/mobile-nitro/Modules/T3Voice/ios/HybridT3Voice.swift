internal import AVFoundation
internal import Foundation
internal import NitroModules

final class HybridT3Voice: HybridT3VoiceSpec {
  private var recorder: AVAudioRecorder?

  func microphonePermission() throws -> String {
    switch AVAudioApplication.shared.recordPermission {
    case .granted: return "granted"
    case .denied: return "denied"
    default: return "undetermined"
    }
  }

  func requestMicrophonePermission() throws -> any Promise<Bool> {
    return .async { await AVAudioApplication.requestRecordPermission() }
  }

  func prepareRecording() throws -> any Promise<String> {
    return .async {
      let session = AVAudioSession.sharedInstance()
      try session.setCategory(.playAndRecord, mode: .spokenAudio, options: [.defaultToSpeaker, .allowBluetoothHFP])
      try session.setActive(true)
      let url = FileManager.default.temporaryDirectory
        .appendingPathComponent("dictation-\(UUID().uuidString).m4a")
      // The format apps/mobile records, which Apple's transcriber reads directly.
      let recorder = try AVAudioRecorder(url: url, settings: [
        AVFormatIDKey: kAudioFormatMPEG4AAC,
        AVSampleRateKey: 16_000,
        AVNumberOfChannelsKey: 1,
        AVEncoderAudioQualityKey: AVAudioQuality.high.rawValue,
      ])
      recorder.isMeteringEnabled = true
      guard recorder.prepareToRecord() else { throw RuntimeError("Could not prepare the microphone") }
      self.recorder = recorder
      return url.path
    }
  }

  func startRecording(maxSeconds: Double) throws {
    guard let recorder else { throw RuntimeError("No recording is prepared") }
    guard recorder.record(forDuration: maxSeconds) else { throw RuntimeError("Could not start recording") }
  }

  func stopRecording() throws -> any Promise<Void> {
    let recorder = self.recorder
    self.recorder = nil
    return .async { recorder?.stop() }
  }

  func sampleRecording() throws -> VoiceRecordingSample? {
    guard let recorder, recorder.isRecording else { return nil }
    recorder.updateMeters()
    return VoiceRecordingSample(
      durationMillis: recorder.currentTime * 1000,
      metering: Double(recorder.averagePower(forChannel: 0)))
  }

  func releaseRecording() throws -> any Promise<Void> {
    return .async {
      try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
  }

  func deleteRecording(path: String) throws {
    try? FileManager.default.removeItem(atPath: path)
  }

  func isAppleSpeechAvailable() throws -> Bool {
    if #available(iOS 26, *) { return AppleSpeechEngine.isAvailable }
    return false
  }

  func preferredLocales() throws -> [String] {
    Locale.preferredLanguages
  }

  func prepareAppleSpeech(locale: String) throws -> any Promise<String?> {
    return .async {
      guard #available(iOS 26, *) else { throw RuntimeError("On-device transcription needs iOS 26") }
      do {
        return try await AppleSpeechEngine.prepare(locale)
      } catch AppleSpeechEngine.Failure.unsupportedLocale {
        return nil
      }
    }
  }

  func transcribeWithAppleSpeech(path: String, locale: String) throws -> any Promise<String> {
    return .async {
      guard #available(iOS 26, *) else { throw RuntimeError("On-device transcription needs iOS 26") }
      return try await AppleSpeechEngine.transcribe(locale, file: URL(fileURLWithPath: path))
    }
  }
}
