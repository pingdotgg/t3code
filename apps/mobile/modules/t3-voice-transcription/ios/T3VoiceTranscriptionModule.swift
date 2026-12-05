import AudioToolbox
import ExpoModulesCore
import Foundation
import UIKit

public class T3VoiceTranscriptionModule: Module {
  public func definition() -> ModuleDefinition {
    Name("T3VoiceTranscription")

    Events("onParakeetState")

    OnCreate {
      ParakeetHost.attach(self)
    }

    OnDestroy {
      ParakeetHost.detach(self)
    }

    Function("getParakeetState") { ParakeetHost.payload(ParakeetHost.engine.snapshot) }

    AsyncFunction("downloadParakeet") { () async throws in
      try await ParakeetHost.run { try await ParakeetHost.engine.download() }
    }

    AsyncFunction("cancelParakeetDownload") { () async in
      await ParakeetHost.engine.cancelDownload()
    }

    AsyncFunction("removeParakeet") { () async in
      await ParakeetHost.engine.remove()
    }

    AsyncFunction("prepareParakeet") { () async throws in
      try await ParakeetHost.run { try await ParakeetHost.engine.prepare() }
    }

    AsyncFunction("transcribeWithParakeet") { (uri: URL) async throws -> String in
      guard uri.isFileURL else { throw CocoaError(.fileReadUnsupportedScheme) }
      return try await ParakeetHost.run { try await ParakeetHost.engine.transcribe(uri) }
    }

    Function("isAppleSpeechAvailable") {
      if #available(iOS 26, *) { return AppleSpeechEngine.isAvailable }
      return false
    }

    AsyncFunction("prepareAppleSpeech") { (locale: String) async throws -> String? in
      guard #available(iOS 26, *) else { throw CocoaError(.featureUnsupported) }
      do {
        return try await AppleSpeechEngine.prepare(locale)
      } catch AppleSpeechEngine.Failure.unsupportedLocale {
        return nil
      }
    }

    AsyncFunction("transcribeWithAppleSpeech") { (uri: URL, locale: String) async throws -> String in
      guard #available(iOS 26, *) else { throw CocoaError(.featureUnsupported) }
      return try await AppleSpeechEngine.transcribe(locale, file: uri)
    }

    AsyncFunction("decodeRecording") { (uri: URL) throws -> Data in
      guard uri.isFileURL else { throw CocoaError(.fileReadUnsupportedScheme) }
      var opened: ExtAudioFileRef?
      try check(ExtAudioFileOpenURL(uri as CFURL, &opened))
      guard let file = opened else { throw CocoaError(.fileReadCorruptFile) }
      defer { ExtAudioFileDispose(file) }
      var format = AudioStreamBasicDescription(
        mSampleRate: 16_000, mFormatID: kAudioFormatLinearPCM,
        mFormatFlags: kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked,
        mBytesPerPacket: 2, mFramesPerPacket: 1, mBytesPerFrame: 2,
        mChannelsPerFrame: 1, mBitsPerChannel: 16, mReserved: 0)
      let formatSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
      try check(ExtAudioFileSetProperty(file, kExtAudioFileProperty_ClientDataFormat, formatSize, &format))
      var pcm = Data()
      var chunk = [Int16](repeating: 0, count: 8192)
      try chunk.withUnsafeMutableBytes { bytes in
        while true {
          var frames = UInt32(bytes.count / 2)
          var buffers = AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(
            mNumberChannels: 1, mDataByteSize: UInt32(bytes.count), mData: bytes.baseAddress))
          try check(ExtAudioFileRead(file, &frames, &buffers))
          if frames == 0 { break }
          let count = Int(frames) * 2
          guard pcm.count + count <= 16_000 * 2 * 301 else { throw CocoaError(.fileReadTooLarge) }
          pcm.append(contentsOf: bytes.prefix(count))
        }
      }
      guard !pcm.isEmpty else { throw CocoaError(.fileReadCorruptFile) }
      return pcm
    }
  }
}

private func check(_ status: OSStatus) throws {
  guard status == noErr else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
}

/// One engine per process: the model stays loaded across module reloads.
private enum ParakeetHost {
  static let engine = ParakeetEngine { snapshot in
    let modules = lock.withLock { attached.compactMap(\.module) }
    for module in modules { module.sendEvent("onParakeetState", payload(snapshot)) }
  }

  private final class Weak {
    weak var module: T3VoiceTranscriptionModule?
    init(_ module: T3VoiceTranscriptionModule) { self.module = module }
  }

  private static let lock = NSLock()
  nonisolated(unsafe) private static var attached: [Weak] = []
  nonisolated(unsafe) private static var observers: [NSObjectProtocol] = []

  static func attach(_ module: T3VoiceTranscriptionModule) {
    lock.withLock {
      attached = attached.filter { $0.module != nil } + [Weak(module)]
      guard observers.isEmpty else { return }
      let center = NotificationCenter.default
      // Downloads only run in the foreground; the model is unloaded once no transcription needs it.
      observers = [
        center.addObserver(
          forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: nil
        ) { _ in
          Task {
            await engine.interruptDownload()
            await engine.unload()
          }
        },
        center.addObserver(
          forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: nil
        ) { _ in Task { await engine.unload() } },
      ]
    }
  }

  static func detach(_ module: T3VoiceTranscriptionModule) {
    lock.withLock { attached = attached.filter { $0.module != nil && $0.module !== module } }
  }

  static func payload(_ snapshot: ParakeetEngine.Snapshot) -> [String: Any] {
    var payload: [String: Any] = [
      "status": snapshot.status.rawValue, "computeUnits": engine.policy.rawValue,
    ]
    if let progress = snapshot.progress { payload["progress"] = progress }
    return payload
  }

  static func run<T>(_ operation: () async throws -> T) async throws -> T {
    do {
      return try await operation()
    } catch let failure as ParakeetEngine.Failure {
      throw ParakeetException(failure)
    }
  }
}

// Expo passes a code to JavaScript only for `Exception` subclasses; any other error arrives as
// "ERR_UNEXPECTED" and the app could not tell a cancel from a failure.
private final class ParakeetException: Exception, @unchecked Sendable {
  init(_ failure: ParakeetEngine.Failure) {
    let code =
      switch failure {
      case .unsupportedDevice: "ERR_PARAKEET_UNSUPPORTED"
      case .notDownloaded: "ERR_PARAKEET_NOT_DOWNLOADED"
      case .damaged: "ERR_PARAKEET_DAMAGED"
      case .loadFailed: "ERR_PARAKEET_LOAD_FAILED"
      case .insufficientStorage: "ERR_PARAKEET_STORAGE"
      case .downloadFailed: "ERR_PARAKEET_DOWNLOAD_FAILED"
      case .interrupted: "ERR_PARAKEET_INTERRUPTED"
      case .cancelled: "ERR_PARAKEET_CANCELLED"
      case .noSpeech: "ERR_PARAKEET_NO_SPEECH"
      }
    super.init(name: "ParakeetException", description: "Parakeet: \(failure)", code: code)
  }
}
