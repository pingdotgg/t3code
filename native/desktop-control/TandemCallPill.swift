import Foundation

/// The live session's pill on the cluster call: who hears the microphone, and what each side is told.
/// The Mac hears until the call has joined, at a moment when nobody is speaking, and again when the
/// call ends: from the start of what was being said, or after the last word the call told.
extension Launcher {
  /// Speech on the Mac is over when nothing is being said and no words are on their way.
  private static let pause: TimeInterval = 0.4

  private var callListening: TandemCall.Listening {
    asleep ? .sleeping : listening ? .listening : .off
  }

  /// One line from the server, which never waits behind the helper's other requests.
  func callLine(_ request: [String: Any]) {
    if let state = request["microphone"] as? String {
      guard sessionVoice, listening else { return }
      if state == "off" {
        _ = setListening(false)
      } else if state == "sleeping", talk == .holding || closing {
        // A held key opened it, so it goes back to off and not to waiting for its name.
        resetHeard()
        stopListening()
      } else {
        sessionMood.sleeping = state == "sleeping"
      }
      return
    }
    if request["accountChanged"] != nil {
      othersCall = call.callId
      if !realtimeEndpointer.shown.isEmpty { othersUtterance = realtimeEndpointer.currentId() }
      return listener.accountChanged()
    }
    if let connect = request["connect"] as? [String: Any],
      let callId = connect["callId"] as? String, let endpoint = connect["endpoint"] as? String,
      let token = connect["token"] as? String
    {
      call.onEvent = { [weak self] in self?.callSays($0) }
      callAsked = false
      call.connect(callId: callId, endpoint: endpoint, token: token)
    } else if request["callId"] as? String != call.callId {
      return
    } else if let hello = request["hello"] as? [String: Any] {
      joinCall(hello)
    } else if let frame = request["frame"] as? [String: Any] {
      call.pass(frame)
    } else if request["stay"] != nil {
      if !call.joined, talk != .armed { call.audio.toLocal() }
    } else if request["close"] != nil {
      call.close()
    }
  }

  /// Before the microphone opens. What is said is kept until it is known who hears it.
  func routeMicrophone() {
    if call.isOpen { call.audio.hold() } else { call.audio.toLocal() }
  }

  /// The microphone opened, closed, or the session fell asleep or woke.
  func tellCall() {
    let state = callListening
    if state == .off {
      if call.joined { call.audio.hold() } else { call.audio.forget() }
      callAsked = false
    }
    if call.joined { return call.listens(state, pushToTalk: pushToTalk) }
    guard state != .off else { return }
    if call.isOpen { askToJoin() } else { reply(["event": "call", "state": "wanted"]) }
  }

  /// Asks once in every pause, because the server may still be deciding on what the Mac heard.
  func joinInPause(at now: TimeInterval) {
    guard call.isOpen, !call.joined, !callAsked, pausedOnMac(at: now) else { return }
    askToJoin()
  }

  /// False while the Mac hears again what the call left.
  func caughtUp(at now: TimeInterval) -> Bool {
    guard isCatchingUp else { return true }
    guard listener.catchUp?.isDone(quiet: now - lastLoud, isOpen: realtimeEndpointer.isOpen) == true
    else { return false }
    heardReplay(at: now)
    return true
  }

  func heardReplay(at now: TimeInterval) {
    guard isCatchingUp else { return }
    isCatchingUp = false
    if let action = realtimeEndpointer.heardAgain(at: now) { performRealtime(action) }
  }

  private func askToJoin() {
    callAsked = true
    reply(["event": "call", "callId": call.callId, "state": "idle"])
  }

  private func pausedOnMac(at now: TimeInterval) -> Bool {
    guard listening, !closing, !isCatchingUp else { return false }
    return asleep || (realtimeEndpointer.shown.isEmpty && now - lastLoud > Self.pause)
  }

  private func joinCall(_ hello: [String: Any]) {
    let now = ProcessInfo.processInfo.systemUptime
    guard sessionVoice, listening, call.audio.isHeld || pausedOnMac(at: now) else {
      callAsked = false
      return
    }
    listener.callJoined()
    call.join(hello, listening: callListening, pushToTalk: pushToTalk)
  }

  /// Whether some of it was said before the account changed, so the next account's call isn't told.
  func isOthers(_ utterance: String) -> Bool {
    utterance == othersUtterance || (!othersCall.isEmpty && utterance.hasPrefix("\(othersCall):"))
  }

  private func callSays(_ event: TandemCall.Event) {
    switch event {
    case .opened:
      if listening { joinInPause(at: ProcessInfo.processInfo.systemUptime) }
    case .live:
      sessionMark.onCall = listening
      reply(["event": "call", "callId": call.callId, "state": "live"])
    case .words(let changed, let rev, let audioMs, let quietMs):
      for utterance in changed { send(utterance, rev: rev, audioMs: audioMs, quietMs: quietMs) }
    case .heardOut:
      if closing { stopListening() }
    case .frame(let frame):
      reply(["event": "call", "callId": call.callId, "frame": frame])
    case .ended(let reason, let again):
      sessionMark.onCall = false
      callAsked = false
      reply(["event": "call", "callId": call.callId, "state": "ended", "reason": reason])
      hearOnMac(again)
    }
  }

  private func hearOnMac(_ again: TandemCallWords.Utterance?) {
    let now = ProcessInfo.processInfo.systemUptime
    let start = call.audio.takeReplayStart()
    if asleep { return }
    if let start { realtimeEndpointer.hearsAgain(from: start) }
    if let again { realtimeEndpointer.resume(again.id, shown: again.text, at: now) }
    if start != nil, listening {
      isCatchingUp = true
    } else if let action = realtimeEndpointer.callStands(at: now) {
      // The microphone went off just then.
      performRealtime(action)
    }
    if closing { finishListening() }
  }

  /// The key was let go, so no more audio brings along what the call left.
  func finishListening() {
    listener.closeMicrophone()
    listener.hear(call.audio.takeReplay())
    listener.finish { [weak self] in
      guard let self, self.closing else { return }
      self.heardReplay(at: ProcessInfo.processInfo.systemUptime)
      self.stopListening()
    }
  }

  private func send(
    _ utterance: TandemCallWords.Utterance, rev: Int, audioMs: Int, quietMs: Int
  ) {
    guard !asleep else { return }
    let heard: [String: Any] = [
      "call": [
        "callId": call.callId, "rev": rev, "settled": utterance.settled, "audioMs": audioMs,
      ],
      "quietMs": quietMs,
    ]
    guard utterance.final, isMeaningfulUtterance(utterance.text) else {
      var event: [String: Any] = ["event": "transcript", "id": utterance.id, "text": utterance.text]
      if isOthers(utterance.id) { event["otherAccount"] = true }
      return reply(event.merging(heard) { _, new in new })
    }
    sendUtterance(
      .init(
        id: utterance.id, rev: rev, final: true, continuation: false, text: utterance.text,
        interrupt: false, voiceStart: nil, voiceEnd: nil), heard: heard)
  }
}
