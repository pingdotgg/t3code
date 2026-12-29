import AVFoundation
import Foundation

/// Full-duplex macOS audio I/O for Tandem live voice models (Gemini Live / relayed voice):
/// - Captures mic audio resampled to 16 kHz mono signed 16-bit PCM (Gemini Live input format).
/// - Plays model audio from 24 kHz mono signed 16-bit PCM via `AVAudioPlayerNode`.
/// - Enables Apple Voice Processing IO (`setVoiceProcessingEnabled(true)`) for hardware acoustic
///   echo cancellation so the user can talk over the live model (barge-in) cleanly.
final class LiveVoiceAudioIO {
  private let queue = DispatchQueue(label: "tandem.livevoice.audio")
  private var engine: AVAudioEngine?
  private var playerNode: AVAudioPlayerNode?
  private var converter: AVAudioConverter?
  private var isPlayingAudio = false
  private var pendingBuffers = 0
  private var configObserver: NSObjectProtocol?

  /// Target capture format expected by Gemini Live: 16 kHz mono Int16 PCM.
  private let captureFormat = AVAudioFormat(
    commonFormat: .pcmFormatInt16,
    sampleRate: 16_000,
    channels: 1,
    interleaved: true
  )!

  /// Playback format produced by Gemini Live: 24 kHz mono Float32 (converted from Int16 PCM).
  private let playbackFormat = AVAudioFormat(
    commonFormat: .pcmFormatFloat32,
    sampleRate: 24_000,
    channels: 1,
    interleaved: false
  )!

  /// Local barge-in threshold above silence when the model is currently speaking.
  private let bargeInLevelThreshold: Float = 0.14
  private var consecutiveLoudFrames = 0

  var onAudioChunk: ((Data) -> Void)?
  var onLevel: ((Float) -> Void)?
  var onLocalBargeIn: (() -> Void)?

  func start(_ done: @escaping (Error?) -> Void) {
    queue.async {
      do {
        try self.openLocked()
        done(nil)
      } catch {
        self.teardownLocked()
        done(error)
      }
    }
  }

  private func openLocked() throws {
      teardownLocked()

      let engine = AVAudioEngine()
      let input = engine.inputNode
      let player = AVAudioPlayerNode()
      engine.attach(player)

      // Hardware acoustic echo cancellation + noise suppression for full-duplex barge-in.
      try? input.setVoiceProcessingEnabled(true)
      try? engine.outputNode.setVoiceProcessingEnabled(true)

      engine.connect(player, to: engine.mainMixerNode, format: playbackFormat)

      let inputFormat = input.outputFormat(forBus: 0)
      guard inputFormat.sampleRate > 0, inputFormat.channelCount > 0 else {
        throw NSError(
          domain: "TandemLiveVoice",
          code: 1,
          userInfo: [NSLocalizedDescriptionKey: "No active microphone input format"]
        )
      }

      guard let converter = AVAudioConverter(from: inputFormat, to: captureFormat) else {
        throw NSError(
          domain: "TandemLiveVoice",
          code: 2,
          userInfo: [NSLocalizedDescriptionKey: "Could not create 16 kHz PCM converter"]
        )
      }
      // Voice processing can report several channels; the first is the cleaned-up voice.
      converter.channelMap = [0]
      self.converter = converter

      // ~40 ms frames for low latency streaming (~640 samples @ 16 kHz = 1280 bytes).
      let tapFrames = AVAudioFrameCount(max(512, Int(inputFormat.sampleRate * 0.04)))
      input.installTap(onBus: 0, bufferSize: tapFrames, format: inputFormat) { [weak self] buffer, _ in
        self?.handleCapturedBuffer(buffer)
      }

      engine.prepare()
      try engine.start()
      player.play()

      self.engine = engine
      self.playerNode = player
      // Headphones coming or going stop the engine; open it again on the new device.
      configObserver = NotificationCenter.default.addObserver(
        forName: .AVAudioEngineConfigurationChange, object: engine, queue: nil
      ) { [weak self] _ in
        self?.queue.asyncAfter(deadline: .now() + 0.3) {
          guard let self, let engine = self.engine, !engine.isRunning else { return }
          try? self.openLocked()
        }
      }
  }

  func stop() {
    queue.async { self.teardownLocked() }
  }

  /// Enqueue a 24 kHz mono signed 16-bit little-endian PCM chunk for immediate playback.
  func enqueuePlaybackPcm24k(_ pcm16Data: Data) {
    let sampleCount = pcm16Data.count / 2
    guard sampleCount > 0 else { return }

    queue.async { [weak self] in
      guard let self, let player = self.playerNode, let engine = self.engine, engine.isRunning else {
        return
      }
      guard let buffer = AVAudioPCMBuffer(
        pcmFormat: self.playbackFormat,
        frameCapacity: AVAudioFrameCount(sampleCount)
      ) else { return }
      buffer.frameLength = AVAudioFrameCount(sampleCount)
      guard let floatChannel = buffer.floatChannelData?[0] else { return }

      pcm16Data.withUnsafeBytes { raw in
        let samples = raw.bindMemory(to: Int16.self)
        for i in 0..<sampleCount {
          floatChannel[i] = Float(Int16(littleEndian: samples[i])) / 32768.0
        }
      }

      if !player.isPlaying { player.play() }
      self.pendingBuffers += 1
      self.isPlayingAudio = true
      player.scheduleBuffer(buffer) { [weak self] in
        self?.queue.async {
          guard let self else { return }
          self.pendingBuffers = max(0, self.pendingBuffers - 1)
          if self.pendingBuffers == 0 { self.isPlayingAudio = false }
        }
      }
    }
  }

  /// Immediately stop any queued model audio (barge-in or Gemini `interrupted` event).
  func interruptPlayback() {
    queue.async { [weak self] in
      guard let self, let player = self.playerNode else { return }
      player.stop()
      self.pendingBuffers = 0
      self.isPlayingAudio = false
      if self.engine?.isRunning == true {
        player.play()
      }
    }
  }

  private func handleCapturedBuffer(_ buffer: AVAudioPCMBuffer) {
    guard let converter else { return }
    let ratio = captureFormat.sampleRate / buffer.format.sampleRate
    let outCapacity = AVAudioFrameCount(ceil(Double(buffer.frameLength) * ratio)) + 16
    guard let converted = AVAudioPCMBuffer(pcmFormat: captureFormat, frameCapacity: outCapacity) else {
      return
    }

    var supplied = false
    var error: NSError?
    let status = converter.convert(to: converted, error: &error) { _, outStatus in
      if supplied {
        outStatus.pointee = .noDataNow
        return nil
      }
      supplied = true
      outStatus.pointee = .haveData
      return buffer
    }
    guard status != .error, error == nil, converted.frameLength > 0,
          let int16Ptr = converted.int16ChannelData?[0] else { return }

    let frames = Int(converted.frameLength)
    var sumSquares: Double = 0
    for i in 0..<frames {
      let norm = Double(int16Ptr[i]) / 32768.0
      sumSquares += norm * norm
    }
    let rms = Float(min(1.0, sqrt(sumSquares / Double(max(1, frames))) * 3.5))
    onLevel?(rms)

    // Instant local barge-in: if user speaks loudly across 3 consecutive frames (~120 ms) while
    // model audio is playing, cut playback immediately even before Gemini sends `interrupted`.
    if isPlayingAudio && rms >= bargeInLevelThreshold {
      consecutiveLoudFrames += 1
      if consecutiveLoudFrames == 3 {
        interruptPlayback()
        onLocalBargeIn?()
      }
    } else if rms < bargeInLevelThreshold * 0.6 {
      consecutiveLoudFrames = 0
    }

    let pcmBytes = Data(bytes: int16Ptr, count: frames * MemoryLayout<Int16>.size)
    onAudioChunk?(pcmBytes)
  }

  private func teardownLocked() {
    if let configObserver { NotificationCenter.default.removeObserver(configObserver) }
    configObserver = nil
    if let engine {
      engine.inputNode.removeTap(onBus: 0)
      playerNode?.stop()
      engine.stop()
    }
    engine = nil
    playerNode = nil
    converter = nil
    pendingBuffers = 0
    isPlayingAudio = false
    consecutiveLoudFrames = 0
  }
}
