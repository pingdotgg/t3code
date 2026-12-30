import AVFoundation

/// Opening the microphone and playing a reply share an audio engine in the live session, so both
/// happen here, one at a time.
let voiceAudioQueue = DispatchQueue(label: "tandem.voice.audio")

/// Plays Tandem's replies from audio: Kokoro's pieces (`play` op: 16-bit mono PCM), queued back to
/// back as the server synthesizes them, and Apple's voice while the microphone cancels echo. Its own
/// engine pauses once the last piece has played, so an idle helper holds no audio hardware.
final class ReplyPlayer {
  private let own: AVAudioEngine
  /// The microphone's engine: only what plays through it is told apart from other sound.
  private var microphone: AVAudioEngine?
  private var node = AVAudioPlayerNode()
  private var format: AVAudioFormat?
  private var queued: [AVAudioPCMBuffer] = []
  /// Frames of finished pieces since the node last started from zero.
  private var finishedFrames: AVAudioFramePosition = 0
  // Completion callbacks from before the last stop must not end a newer reply.
  private var generation = 0
  // After a stop (the mic opening), the rest of that reply is dropped until the next one starts.
  private var accepting = false
  /// Changed on `voiceAudioQueue` only.
  let turn = SpokenTurn()

  private let played: AVAudioPlayerNodeCompletionCallbackType
  private var engine: AVAudioEngine { microphone ?? own }

  /// `.dataPlayedBack` never comes from an engine that renders to memory.
  init(
    engine: AVAudioEngine = AVAudioEngine(),
    played: AVAudioPlayerNodeCompletionCallbackType = .dataPlayedBack
  ) {
    own = engine
    self.played = played
    own.attach(node)
    turn.isQuiet = { [weak self] in self?.queued.isEmpty ?? true }
    // Its output went away, and nothing says that what is queued won't play.
    NotificationCenter.default.addObserver(
      forName: .AVAudioEngineConfigurationChange, object: own, queue: nil
    ) { [weak self] _ in
      voiceAudioQueue.async {
        guard let self, self.microphone == nil, !self.own.isRunning, !self.queued.isEmpty else { return }
        self.halt()
        self.turn.check()
      }
    }
  }

  /// The reply that comes next has this turn. `speech` is Apple's voice, which says itself when it is done.
  func begin(_ id: Int, speech: AVSpeechUtterance? = nil) {
    voiceAudioQueue.async { self.turn.begin(id, speech: speech) }
  }

  /// Nothing more of that reply comes; `cut` also silences it.
  func end(_ id: Int, cut: Bool, silence: @escaping () -> Void) {
    voiceAudioQueue.async {
      if cut, self.turn.id == id { return DispatchQueue.main.async(execute: silence) }
      self.turn.end(id)
    }
  }

  func play(_ data: Data, rate: Double, first: Bool) {
    let count = data.count / 2
    guard count > 0, rate > 0,
      let format = AVAudioFormat(
        commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 1, interleaved: false),
      let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(count)),
      let out = buffer.floatChannelData?[0]
    else { return first ? stop(by: .next) : () }
    buffer.frameLength = AVAudioFrameCount(count)
    data.withUnsafeBytes { raw in
      for i in 0..<count {
        let sample = raw.loadUnaligned(fromByteOffset: i * 2, as: Int16.self)
        out[i] = Float(Int16(littleEndian: sample)) / 32768
      }
    }
    play(buffer, first: first)
  }

  func play(_ buffer: AVAudioPCMBuffer, first: Bool) {
    voiceAudioQueue.async {
      if first {
        self.halt()
        self.accepting = true
      }
      if self.accepting { self.schedule(buffer) }
    }
  }

  /// Cuts off the reply being played and drops what is queued.
  func stop(by cause: SpokenTurn.Cut = .user) {
    voiceAudioQueue.async {
      self.accepting = false
      self.halt()
      self.turn.cut(by: cause)
    }
  }

  /// Cuts off a reply the user talks over, and tells of it when there is none.
  func talkedOver() {
    voiceAudioQueue.async {
      guard !self.queued.isEmpty || self.turn.id == nil else { return }
      self.accepting = false
      self.halt()
      self.turn.cut(by: .user)
    }
  }

  /// Plays through the microphone's running engine, or its own again; a reply goes on where it was.
  /// On `voiceAudioQueue`, and before that engine stops, which would lose the place.
  func move(to next: AVAudioEngine?) {
    guard next !== microphone else { return }
    let rest = unplayed()
    halt()
    engine.detach(node)
    format = nil
    microphone = next
    // A stopped node can still drop what is queued on it next.
    node = AVAudioPlayerNode()
    engine.attach(node)
    rest.forEach(schedule)
    turn.check()
  }

  private func schedule(_ buffer: AVAudioPCMBuffer) {
    if format != buffer.format {
      // Another rate means another voice, so nothing of this reply is waiting.
      node.stop()
      engine.disconnectNodeOutput(node)
      engine.connect(node, to: engine.mainMixerNode, format: buffer.format)
      format = buffer.format
    }
    if !engine.isRunning {
      // The microphone is being reopened on another device, and `move` plays what waits.
      if microphone != nil { return queued.append(buffer) }
      do { try own.start() } catch { return }
    }
    queued.append(buffer)
    let scheduled = generation
    node.scheduleBuffer(buffer, completionCallbackType: played) { [weak self] _ in
      voiceAudioQueue.async {
        guard let self, scheduled == self.generation else { return }
        self.finishedFrames += AVAudioFramePosition(self.queued.removeFirst().frameLength)
        if self.queued.isEmpty {
          self.halt()
          self.turn.check()
        }
      }
    }
    if !node.isPlaying { node.play() }
  }

  private func halt() {
    generation += 1
    queued = []
    finishedFrames = 0
    node.stop()
    if microphone == nil, own.isRunning { own.pause() }
  }

  private func unplayed() -> [AVAudioPCMBuffer] {
    guard let current = queued.first else { return [] }
    let played = node.lastRenderTime.flatMap { node.playerTime(forNodeTime: $0) }?.sampleTime ?? 0
    let from = AVAudioFrameCount(
      max(0, min(played - finishedFrames, AVAudioFramePosition(current.frameLength))))
    guard from > 0 else { return queued }
    let left = current.frameLength - from
    guard left > 0, let rest = AVAudioPCMBuffer(pcmFormat: current.format, frameCapacity: left),
      let samples = current.floatChannelData?[0], let out = rest.floatChannelData?[0]
    else { return Array(queued.dropFirst()) }
    rest.frameLength = left
    out.update(from: samples + Int(from), count: Int(left))
    return [rest] + queued.dropFirst()
  }
}

/// Tells the user talking over Tandem from a click or a cough: loud for about 120 ms in a row.
struct TalkOver {
  static let loud: Float = 0.14
  static let lasting: TimeInterval = 0.12
  private var since: TimeInterval = 0

  /// `level` is the loudness of the next `seconds` of cleaned-up microphone audio.
  mutating func hears(_ level: Float, for seconds: TimeInterval) -> Bool {
    if level >= Self.loud {
      let before = since
      since += seconds
      return before < Self.lasting && since >= Self.lasting
    }
    if level < Self.loud * 0.6 { since = 0 }
    return false
  }
}

/// The scale the older live voice measures talking over it by.
func loudness(of buffer: AVAudioPCMBuffer) -> Float {
  guard let samples = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return 0 }
  var squares: Float = 0
  for i in 0..<Int(buffer.frameLength) { squares += samples[i] * samples[i] }
  return min(1, (squares / Float(buffer.frameLength)).squareRoot() * 3.5)
}

func seconds(of buffer: AVAudioPCMBuffer) -> TimeInterval {
  Double(buffer.frameLength) / buffer.format.sampleRate
}

/// Apple's voices write 16-bit or float audio, and a mixer takes only float.
func floatMono(_ buffer: AVAudioPCMBuffer) -> AVAudioPCMBuffer? {
  guard buffer.frameLength > 0,
    let format = AVAudioFormat(
      commonFormat: .pcmFormatFloat32, sampleRate: buffer.format.sampleRate, channels: 1,
      interleaved: false),
    let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: buffer.frameLength),
    let converter = AVAudioConverter(from: buffer.format, to: format)
  else { return nil }
  do { try converter.convert(to: out, from: buffer) } catch { return nil }
  return out
}

let replyPlayer = ReplyPlayer()
