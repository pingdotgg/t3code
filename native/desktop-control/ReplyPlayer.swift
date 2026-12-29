import AVFoundation

/// Plays Tandem's Kokoro replies (`play` op): 16-bit mono PCM pieces, queued back to back as the
/// server synthesizes them. The engine pauses once the last piece has played, so an idle helper
/// holds no audio hardware. Main thread only.
final class ReplyPlayer {
  private let engine = AVAudioEngine()
  private let node = AVAudioPlayerNode()
  private var rate: Double = 0
  private var pending = 0
  // Completion callbacks from before the last stop must not pause a newer reply.
  private var generation = 0
  // After a stop (the mic opening), the rest of that reply is dropped until the next one starts.
  private var accepting = false

  init() {
    engine.attach(node)
  }

  func play(_ data: Data, rate: Double, first: Bool) {
    if first {
      stop()
      accepting = true
    }
    guard accepting else { return }
    let count = data.count / 2
    guard count > 0, rate > 0,
      let format = AVAudioFormat(
        commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 1, interleaved: false),
      let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)),
      let out = buffer.floatChannelData?[0]
    else { return }
    buffer.frameLength = AVAudioFrameCount(count)
    data.withUnsafeBytes { raw in
      for i in 0..<count {
        let sample = raw.loadUnaligned(fromByteOffset: i * 2, as: Int16.self)
        out[i] = Float(Int16(littleEndian: sample)) / 32768
      }
    }
    if self.rate != rate {
      node.stop()
      engine.disconnectNodeOutput(node)
      engine.connect(node, to: engine.mainMixerNode, format: format)
      self.rate = rate
    }
    if !engine.isRunning {
      do { try engine.start() } catch { return }
    }
    pending += 1
    let scheduled = generation
    node.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
      DispatchQueue.main.async {
        guard let self, scheduled == self.generation else { return }
        self.pending -= 1
        if self.pending == 0 { self.engine.pause() }
      }
    }
    if !node.isPlaying { node.play() }
  }

  /// Cuts off the reply being played and drops what is queued.
  func stop() {
    accepting = false
    generation += 1
    pending = 0
    node.stop()
    if engine.isRunning { engine.pause() }
  }
}

let replyPlayer = ReplyPlayer()
