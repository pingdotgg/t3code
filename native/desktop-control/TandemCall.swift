import Foundation

/// The live connection to the orchestrator on our cluster, through TruSphere
/// (packages/contracts/src/tandemCall.ts). It carries the microphone's audio itself, and hands
/// everything else between the call and The Hub's server. Nothing said is logged or stored.
final class TandemCall: NSObject, URLSessionWebSocketDelegate {
  enum Event {
    /// The connection is up, and nothing was sent on it yet.
    case opened
    /// The call listens and decides.
    case live
    case words([TandemCallWords.Utterance], rev: Int, audioMs: Int, quietMs: Int)
    /// The microphone closed, and every word it heard is out.
    case heardOut
    case frame([String: Any])
    /// `again`: what was being said, which the Mac hears again from its start.
    case ended(reason: String, again: TandemCallWords.Utterance?)
  }

  enum Listening: String { case listening, sleeping, off }

  /// A connection that does not answer within this is treated as dropped.
  private static let answersWithin: TimeInterval = 5
  /// How long it may take to be ready, or to send the last words after the key is let go.
  private static let repliesWithin: TimeInterval = 10
  private static let closeReasons = [
    4400: "unsupported-protocol", 4403: "revoked", 4429: "busy", 4503: "offline",
  ]
  /// 100 ms, the longest audio frame a call takes.
  private static let longestFrame = 100 * TandemCallAudio.bytesPerMs

  let audio = TandemCallAudio()
  /// Called on the main thread.
  var onEvent: ((Event) -> Void)?

  // For the main thread, where the pill decides who hears the microphone.
  private(set) var callId = ""
  private(set) var isOpen = false
  /// The call was told who is talking to it, so the microphone is its own.
  private(set) var joined = false
  private(set) var live = false

  private let queue = DispatchQueue(label: "tandem.call")
  private lazy var delegateQueue: OperationQueue = {
    let operations = OperationQueue()
    operations.underlyingQueue = queue
    operations.maxConcurrentOperationCount = 1
    return operations
  }()

  // On `queue`.
  private var current = ""
  private var over = true
  private var session: URLSession?
  private var task: URLSessionWebSocketTask?
  private var words = TandemCallWords(callId: "")
  /// The newest transcript.
  private var newest = (rev: 0, audioMs: 0)
  private var hello = false
  private enum Reply { case ready, lastWords }
  /// The reply the pill waits for, and since when.
  private var owed: (reply: Reply, since: Date)?
  private var refused: String?
  private var listening = Listening.off
  private var microphoneOpen = false
  /// Off sends nothing, so what the server says meanwhile waits here.
  private var later: [[String: Any]] = []
  private var timer: DispatchSourceTimer?
  private var pinged = false

  // MARK: From the pill, on the main thread

  func connect(callId: String, endpoint: String, token: String) {
    self.callId = callId
    isOpen = false
    joined = false
    live = false
    queue.async { [self] in
      hangUp()
      current = callId
      over = false
      guard let url = URL(string: endpoint) else { return finish("offline") }
      words = TandemCallWords(callId: callId)
      newest = (0, 0)
      var request = URLRequest(url: url)
      request.timeoutInterval = 15
      request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
      let session = URLSession(configuration: .ephemeral, delegate: self, delegateQueue: delegateQueue)
      let task = session.webSocketTask(with: request)
      self.session = session
      self.task = task
      task.resume()
      receive(on: task)
    }
  }

  /// Gives the call the microphone, and first the audio held for it.
  func join(_ frame: [String: Any], listening: Listening, pushToTalk: Bool) {
    guard isOpen, !joined else { return }
    joined = true
    queue.async { [self] in
      guard task != nil else { return }
      var frame = frame
      frame["listening"] = listening.rawValue
      hello = true
      owed = (.ready, Date())
      self.listening = listening
      microphoneOpen = true
      send(frame)
      send(["type": "mic", "state": "open", "pushToTalk": pushToTalk])
      takeAudio(fresh: true)
    }
  }

  /// What the microphone does now. The caller holds the audio before it opens or closes it.
  func listens(_ state: Listening, pushToTalk: Bool) {
    queue.async { [self] in
      guard hello, state != listening else { return }
      if state == .off {
        closeMicrophone(pushToTalk: pushToTalk)
        if owed?.reply == .lastWords { owed = nil }
      }
      let before = listening
      listening = state
      if before == .off {
        microphoneOpen = true
        send(["type": "mic", "state": "open", "pushToTalk": pushToTalk])
      }
      send(["type": "listening", "state": state.rawValue])
      guard state != .off else { return }
      // What was said while it slept is not for the session.
      if before == .sleeping { audio.forget() }
      if before == .off { takeAudio(fresh: false) }
      let waiting = later
      later = []
      for frame in waiting { send(frame) }
    }
  }

  /// The key was let go: `heardOut` follows once the last words are in.
  func letGo(pushToTalk: Bool) {
    queue.async { [self] in
      guard hello, task != nil else { return }
      closeMicrophone(pushToTalk: pushToTalk)
      owed = (.lastWords, Date())
    }
  }

  /// A frame from the server.
  func pass(_ frame: [String: Any]) {
    queue.async { [self] in
      guard hello else { return }
      if listening != .off { return send(frame) }
      if frame["type"] as? String != "spoke" { later.append(frame) }
    }
  }

  func close(_ reason: String = "closed") {
    queue.async { [self] in finish(reason) }
  }

  // MARK: On the queue

  private func closeMicrophone(pushToTalk: Bool) {
    guard microphoneOpen else { return }
    microphoneOpen = false
    send(["type": "mic", "state": "closed", "pushToTalk": pushToTalk])
  }

  private func takeAudio(fresh: Bool) {
    guard let task else { return }
    audio.toCall(fresh: fresh) { pcm in
      var rest = pcm[...]
      while !rest.isEmpty {
        task.send(.data(Data(rest.prefix(Self.longestFrame)))) { _ in }
        rest = rest.dropFirst(Self.longestFrame)
      }
    }
  }

  private func send(_ frame: [String: Any]) {
    guard let task, let data = try? JSONSerialization.data(withJSONObject: frame),
      let text = String(data: data, encoding: .utf8)
    else { return }
    task.send(.string(text)) { _ in }
  }

  private func receive(on task: URLSessionWebSocketTask) {
    task.receive { [weak self] result in
      self?.queue.async {
        guard let self, self.task === task else { return }
        guard case .success(let message) = result else {
          return self.finish(closed: task.closeCode)
        }
        if case .string(let text) = message,
          let frame = try? JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any]
        {
          self.take(frame)
        }
        if self.task === task { self.receive(on: task) }
      }
    }
  }

  private func take(_ frame: [String: Any]) {
    switch frame["type"] as? String {
    case "ready":
      if owed?.reply == .ready { owed = nil }
      tell(.live)
    case "transcript":
      newest = (frame["rev"] as? Int ?? 0, frame["audioMs"] as? Int ?? 0)
      let changed = words.take(
        keep: frame["keep"] as? Int ?? 0, settled: frame["settled"] as? [String] ?? [],
        tail: frame["tail"] as? [String] ?? [], audioMs: newest.audioMs,
        starts: frame["starts"] as? [Double] ?? [], ends: frame["ends"] as? [Double] ?? [])
      audio.settled(throughMs: words.finishedMs)
      tell(changed)
      if frame["final"] as? Bool == true {
        owed = nil
        tell(.heardOut)
      }
    case "refused":
      refused = frame["reason"] as? String
    case "action", "decision", "wake":
      tell(.frame(frame))
    default: break
    }
  }

  private func tell(_ changed: [TandemCallWords.Utterance]) {
    tell(
      .words(
        changed, rev: newest.rev, audioMs: newest.audioMs,
        quietMs: audio.quietMs(after: newest.audioMs)))
  }

  private func tell(_ event: Event) {
    let from = current
    DispatchQueue.main.async { [self] in
      // A new connection was asked for meanwhile.
      guard from == callId else { return }
      switch event {
      case .opened: isOpen = true
      case .live: live = true
      case .ended:
        isOpen = false
        joined = false
        live = false
        // The microphone can have opened since, and is held for this call.
        audio.toLocal()
      default: break
      }
      onEvent?(event)
    }
  }

  private func finish(_ reason: String) {
    guard !over else { return }
    over = true
    var again: TandemCallWords.Utterance?
    if hello {
      let rest = words.rest(keptMs: audio.keptFromMs)
      if rest.isHeardAgain, listening == .listening {
        again = rest.unfinished
      } else if let stands = rest.unfinished {
        // Before the end, so that whoever decides next has every word.
        tell([stands])
      }
      if !audio.isHeld, listening != .listening { audio.forget() }
      audio.settled(throughMs: rest.fromMs)
    }
    audio.toLocal()
    hangUp()
    tell(.ended(reason: reason, again: again))
  }

  private func finish(closed code: URLSessionWebSocketTask.CloseCode) {
    finish(refused ?? Self.closeReasons[code.rawValue] ?? "dropped")
  }

  private func hangUp() {
    timer?.cancel()
    timer = nil
    task?.cancel(with: .normalClosure, reason: nil)
    task = nil
    session?.invalidateAndCancel()
    session = nil
    hello = false
    owed = nil
    refused = nil
    pinged = false
    later = []
    listening = .off
    microphoneOpen = false
  }

  private func startWatching(_ task: URLSessionWebSocketTask) {
    let timer = DispatchSource.makeTimerSource(queue: queue)
    timer.schedule(deadline: .now() + Self.answersWithin, repeating: Self.answersWithin)
    timer.setEventHandler { [weak self] in
      guard let self, self.task === task else { return }
      let late = self.owed.map { -$0.since.timeIntervalSinceNow > Self.repliesWithin } ?? false
      if self.pinged || late {
        return self.finish("slow")
      }
      self.pinged = true
      task.sendPing { [weak self] error in
        guard error == nil else { return }
        self?.queue.async { if self?.task === task { self?.pinged = false } }
      }
    }
    timer.resume()
    self.timer = timer
  }

  func urlSession(
    _: URLSession, webSocketTask task: URLSessionWebSocketTask, didOpenWithProtocol _: String?
  ) {
    guard task === self.task else { return }
    startWatching(task)
    tell(.opened)
  }

  func urlSession(
    _: URLSession, webSocketTask task: URLSessionWebSocketTask,
    didCloseWith code: URLSessionWebSocketTask.CloseCode, reason _: Data?
  ) {
    if task === self.task { finish(closed: code) }
  }
}
