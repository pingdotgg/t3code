import AVFoundation

/// Tells the server when a reply it numbered is over, so that it can say the next one: played out,
/// cut off, or unable to play. On `voiceAudioQueue`, except where Apple's voice calls it.
final class SpokenTurn: NSObject, AVSpeechSynthesizerDelegate {
  /// `next`: another reply came, which the server hears of as the user's doing.
  enum Cut: String { case user, stop, next }

  private(set) var id: Int?
  /// The server has sent all of it.
  private var ended = false
  /// Apple's voice while it has more to say.
  private var speech: AVSpeechUtterance?
  /// Whether no audio waits in the player.
  var isQuiet: () -> Bool = { true }
  /// Without a number: the user talked while there was no reply.
  var over: (Int?, Cut?) -> Void = { _, _ in }

  func begin(_ id: Int, speech: AVSpeechUtterance?) {
    cut(by: .next)
    self.id = id
    self.speech = speech
    ended = false
  }

  func end(_ id: Int) {
    // It never began here, or was over before its end was known.
    guard id == self.id else { return over(id, nil) }
    ended = true
    check()
  }

  func check() {
    if ended, speech == nil, isQuiet() { finish(nil) }
  }

  func cut(by cause: Cut) {
    if id != nil {
      finish(cause == .next ? .user : cause)
    } else if cause == .user {
      // The next reply can be on its way here.
      over(nil, cause)
    }
  }

  private func finish(_ cut: Cut?) {
    guard let id else { return }
    self.id = nil
    speech = nil
    over(id, cut)
  }

  /// Apple's voice has no more of `utterance`. Through the main queue, as the audio it wrote before.
  func spoke(_ utterance: AVSpeechUtterance) {
    DispatchQueue.main.async {
      voiceAudioQueue.async {
        guard self.speech === utterance else { return }
        self.speech = nil
        self.check()
      }
    }
  }

  func speechSynthesizer(_: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
    spoke(utterance)
  }

  func speechSynthesizer(_: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
    spoke(utterance)
  }
}
