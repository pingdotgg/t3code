import AVFoundation
import ExpoModulesCore
import Speech

private final class VoiceUnavailableException: Exception {
  override var code: String { "ERR_VOICE_UNAVAILABLE" }
  override var reason: String { "Live voice transcription is unavailable." }
}

private final class VoiceBusyException: Exception {
  override var code: String { "ERR_VOICE_BUSY" }
  override var reason: String { "Another live voice transcription is already active." }
}

private final class VoiceAudioFormatException: Exception {
  override var code: String { "ERR_VOICE_AUDIO_FORMAT" }
  override var reason: String { "Live voice transcription could not configure audio capture." }
}

public final class T3VoiceInputModule: Module {
  private var session: AnyObject?

  public func definition() -> ModuleDefinition {
    Name("T3VoiceInput")
    Events("onVoiceInput")

    Function("isAvailable") { () -> Bool in
      if #available(iOS 26.0, *) { return SpeechTranscriber.isAvailable }
      return false
    }
    AsyncFunction("prepare") { (locale: String) -> String? in
      guard #available(iOS 26.0, *) else { throw VoiceUnavailableException() }
      do {
        return try await LiveVoiceSession.prepare(locale: locale)
      } catch {
        throw self.bridgeError(error)
      }
    }
    AsyncFunction("start") { (id: String, locale: String, limit: Double) in
      try await self.start(id: id, locale: locale, limit: limit)
    }
    AsyncFunction("stop") { (id: String) -> String in
      try await self.stop(id: id)
    }
    AsyncFunction("cancel") { (id: String) in
      await self.cancel(id: id)
    }
    OnDestroy {
      Task { @MainActor in
        if #available(iOS 26.0, *), let session = self.session as? LiveVoiceSession {
          await session.cancel()
          self.session = nil
        }
      }
    }
  }

  @MainActor
  private func start(id: String, locale: String, limit: Double) async throws {
    guard #available(iOS 26.0, *) else { throw VoiceUnavailableException() }
    guard session == nil else { throw VoiceBusyException() }
    let voice = LiveVoiceSession(id: id) { [weak self] event in
      self?.sendEvent("onVoiceInput", event)
    }
    session = voice
    do {
      try await voice.start(locale: locale, limit: limit)
    } catch {
      await voice.cancel()
      if session === voice { session = nil }
      throw bridgeError(error)
    }
  }

  @MainActor
  private func stop(id: String) async throws -> String {
    guard #available(iOS 26.0, *), let voice = session as? LiveVoiceSession,
      voice.id == id else { throw VoiceUnavailableException() }
    defer { if session === voice { session = nil } }
    do {
      return try await voice.stop()
    } catch {
      throw bridgeError(error)
    }
  }

  @MainActor
  private func cancel(id: String) async {
    guard #available(iOS 26.0, *), let voice = session as? LiveVoiceSession,
      voice.id == id else { return }
    await voice.cancel()
    if session === voice { session = nil }
  }

  private func bridgeError(_ error: Error) -> Error {
    switch error {
    case LiveVoiceError.unavailable:
      return VoiceUnavailableException()
    case LiveVoiceError.busy:
      return VoiceBusyException()
    case LiveVoiceError.audioFormat:
      return VoiceAudioFormatException()
    default:
      return error
    }
  }
}
