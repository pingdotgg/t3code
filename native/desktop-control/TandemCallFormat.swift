import AVFoundation

/// How the cluster call takes audio.
let callAudioFormat = AVAudioFormat(
  commonFormat: .pcmFormatInt16, sampleRate: 16_000, channels: 1, interleaved: true)!

/// The converter keeps what it needs between buffers of one stream.
func converted(_ buffer: AVAudioPCMBuffer, by converter: AVAudioConverter) -> AVAudioPCMBuffer? {
  let ratio = converter.outputFormat.sampleRate / converter.inputFormat.sampleRate
  let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 16
  guard let out = AVAudioPCMBuffer(pcmFormat: converter.outputFormat, frameCapacity: capacity) else {
    return nil
  }
  var fed = false
  var error: NSError?
  converter.convert(to: out, error: &error) { _, status in
    if fed {
      status.pointee = .noDataNow
      return nil
    }
    fed = true
    status.pointee = .haveData
    return buffer
  }
  return error == nil && out.frameLength > 0 ? out : nil
}

func pcmData(_ buffer: AVAudioPCMBuffer) -> Data? {
  guard let samples = buffer.int16ChannelData?[0] else { return nil }
  return Data(bytes: samples, count: Int(buffer.frameLength) * 2)
}

func pcmBuffer(_ pcm: Data) -> AVAudioPCMBuffer? {
  let frames = AVAudioFrameCount(pcm.count / 2)
  guard frames > 0, let buffer = AVAudioPCMBuffer(pcmFormat: callAudioFormat, frameCapacity: frames),
    let samples = buffer.int16ChannelData?[0]
  else { return nil }
  buffer.frameLength = frames
  pcm.withUnsafeBytes { raw in
    UnsafeMutableRawPointer(samples).copyMemory(from: raw.baseAddress!, byteCount: Int(frames) * 2)
  }
  return buffer
}
