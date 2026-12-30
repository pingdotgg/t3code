// t3-desktop-control: the long-running macOS helper behind Tandem (TruHub's desktop control).
// One JSON request per stdin line, one JSON reply per stdout line, echoing the request's "id".
// All points are global display points, top-left origin (the CGDisplayBounds space).
//
// Architecture:
//   - PointerEngine.swift: per-turn pointer borrowing, 60 Hz keep-hidden, parked user cursor,
//     PointerPassthrough + delivery verification, physical user takeover, UCKeyTranslate typing,
//     pixel scrolling, flagsChanged modifiers, and HID event delivery.
//   - CaptureEngine.swift: persistent live ScreenCaptureKit SCStream ring buffer + screenshot
//     fallback, and the listening stream of changed tiles (geometry in FrameTiling.swift).
//   - CursorEngine.swift: full-display static overlay panels, 1000 Hz SkydiveCursorMotion physics,
//     boolean-unioned liquid trails, pinned screen-space ripples, and Blossom flight/docking.
//   - InkEngine.swift: per-display LocalAnnotationBoard, Liquid Glass interactive platters,
//     Dynamic Type + SF Symbol labels, CPU physics-brushed RasterInk, InkCursor nib, blur-dissolve
//     removal, and hover InkClosePanel.
//   - ReaderPanel.swift: floating, scrollable Liquid Glass card for long text (`reader` op).
//   - TandemCards.swift, TandemCardPanel.swift, TandemCardPlacement.swift, TandemWindowWatch.swift:
//     the live session's cards, kept beside what they are about (`card` and `card-clear` ops).
//   - ReplyPlayer.swift: queued PCM playback of Kokoro replies (`play` op).
//   - BlossomView.swift: Metal optical-refraction Blossom orb.
//   - ConfirmPill.swift: interactive Liquid Glass ClickPausePill + active Tab-swallowing tap.
//   - AccessibilityEngine.swift, TandemBrowserTabs.swift, TandemGeometry.swift: the core tools
//     that read and drive windows, controls and browser tabs by name.
//   - Launcher.swift: Liquid Glass pill, multiline growing editor, 100-entry history, Option+Space /
//     Cmd+Shift+. shortcuts, voice chimes, FFT SpeechEnvelope, and Mission Control awareness.

import AppKit
import ApplicationServices
import Carbon.HIToolbox

// "TRUHUB" in field 42 (kCGEventSourceUserData) marks every synthetic event this helper posts.
let eventTag: Int64 = 0x5452_5548_5542
let escapeKeyCode: CGKeyCode = 53

// MARK: - Output & Main-Thread Helper

let outputLock = NSLock()
func reply(_ object: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
  outputLock.lock()
  FileHandle.standardOutput.write(data)
  FileHandle.standardOutput.write(Data([0x0A]))
  outputLock.unlock()
}

func onMain<T>(_ body: () -> T) -> T {
  Thread.isMainThread ? body() : DispatchQueue.main.sync(execute: body)
}

// MARK: - Geometry & Overlay Panel Factory

struct Display {
  let id: CGDirectDisplayID
  let bounds: CGRect
  let main: Bool
}

func displays() -> [Display] {
  var count: UInt32 = 0
  CGGetActiveDisplayList(0, nil, &count)
  var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
  CGGetActiveDisplayList(count, &ids, &count)
  let main = CGMainDisplayID()
  return ids.map { Display(id: $0, bounds: CGDisplayBounds($0), main: $0 == main) }
}

/// Cocoa's global space has its origin at the bottom-left of the primary display.
func cocoaPoint(_ p: CGPoint) -> NSPoint {
  NSPoint(x: p.x, y: CGDisplayBounds(CGMainDisplayID()).height - p.y)
}

func pointerLocation() -> CGPoint { CGEvent(source: nil)?.location ?? .zero }

/// Where the user is working: the front app's window, else their pointer's display, else the main one.
func activeDisplay() -> Display {
  let all = displays()
  if let index = workingDisplayIndex(
    focused: frontWindowCenter(), pointer: pointer.userLocation, in: all.map(\.bounds))
  {
    return all[index]
  }
  let main = CGMainDisplayID()
  return Display(id: main, bounds: CGDisplayBounds(main), main: true)
}

/// Centre of the frontmost app's topmost ordinary (layer 0) window.
private func frontWindowCenter() -> CGPoint? {
  guard let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier,
    let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
      as? [[String: Any]]
  else { return nil }
  for window in windows {
    guard window[kCGWindowOwnerPID as String] as? pid_t == pid,
      window[kCGWindowLayer as String] as? Int == 0,
      let dictionary = window[kCGWindowBounds as String] as? NSDictionary,
      let bounds = CGRect(dictionaryRepresentation: dictionary)
    else { continue }
    return CGPoint(x: bounds.midX, y: bounds.midY)
  }
  return nil
}

func point(_ value: Any?) -> CGPoint? {
  guard let d = value as? [String: Any], let x = d["x"] as? Double, let y = d["y"] as? Double
  else { return nil }
  return CGPoint(x: x, y: y)
}

func overlayPanel(frame: NSRect, levelOffset: Int) -> NSPanel {
  let panel = NSPanel(
    contentRect: frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
  panel.isOpaque = false
  panel.backgroundColor = .clear
  panel.hasShadow = false
  panel.ignoresMouseEvents = true
  panel.hidesOnDeactivate = false
  panel.animationBehavior = .none
  panel.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.popUpMenuWindow)) + levelOffset)
  panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
  return panel
}

// MARK: - Stopping & Session Lifecycle

struct Stopped: Error {}

let stopSignal = StopSignal()
func stopRequested() -> Bool { stopSignal.current != nil }

/// Main thread only. Does nothing unless the agent is at work, so Escape stays Escape otherwise.
func requestStop(_ why: String) {
  guard session.active else { return }
  stopSignal.set(why)
  launcher.speak("")
  // If the call drops now, the Mac doesn't hear what was called off again.
  launcher.call.audio.forget()
  confirmPill.cancel()
  reply(["event": "stop", "reason": why])
  session.finish("Stopped")
}

/// Tracks the active Tandem turn across tool calls so pointer borrowing & cursor flight persist
/// seamlessly for the entire reply (matching Skydive's per-reply acquire/restore lifecycle).
final class Session {
  private(set) var active = false
  private var running = 0
  private var tracked = false
  private var trackedText = "Thinking"
  private var idle: DispatchWorkItem?
  private static let quiet: TimeInterval = 20

  /// Between steps the session's pill keeps saying what the work is; today's pill says "Thinking".
  private var steady: String { launcher.sessionVoice ? trackedText : "Thinking" }

  func begin(_ status: String) {
    idle?.cancel()
    running += 1
    start()
    launcher.agentWorking(status)
  }

  func say(_ status: String) { if active { launcher.say(status) } }

  /// Why a step is held up, said between commands, where the pill otherwise reads "Thinking".
  func notice(_ words: String) {
    if active {
      launcher.say(words.isEmpty ? steady : words)
    } else if !words.isEmpty {
      begin(words)
      end()
    }
  }

  func end() {
    running = max(0, running - 1)
    guard active, running == 0 else { return }
    if tracked {
      launcher.say(steady)
      return
    }
    let item = DispatchWorkItem { [weak self] in self?.finish("Done") }
    idle = item
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.quiet, execute: item)
  }

  func track(working: Bool, text: String) {
    if working {
      tracked = true
      trackedText = text
      idle?.cancel()
      start()
      launcher.agentWorking(running > 0 ? text : steady)
    } else {
      finish(text)
    }
  }

  func finish(_ word: String) {
    idle?.cancel()
    tracked = false
    // Release borrowed real pointer once per reply/turn (warps back unless user took over).
    pointerPassthrough.endClickThrough()
    pointer.release()
    guard active else {
      launcher.agentFinished(word)
      return
    }
    active = false
    globalHotkeys.unregisterStop()
    cursorEngine.dockToBlossom(voiceLinger: launcher.listening && word == "Done")
    launcher.agentFinished(word)
    menuBar.refresh()
  }

  private func start() {
    guard !active else { return }
    active = true
    globalHotkeys.registerStop()
    menuBar.refresh()
  }
}

let session = Session()

// MARK: - Menu Bar

final class MenuBar: NSObject, NSMenuDelegate {
  private var item: NSStatusItem?
  private lazy var icon: NSImage? = {
    let image = NSImage(data: Data(markSVG.utf8))
    image?.size = NSSize(width: 15, height: 15)
    image?.isTemplate = true
    return image
  }()

  func refresh() {
    let count = inkEngine.marks.count
    let item =
      self.item
      ?? {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        let menu = NSMenu()
        menu.delegate = self
        item.menu = menu
        item.button?.imagePosition = .imageLeading
        self.item = item
        return item
      }()
    item.button?.image = icon
    item.button?.title = count == 0 ? "" : count == 1 ? " 1 mark" : " \(count) marks"
    item.button?.toolTip = "Tandem"
  }

  func menuNeedsUpdate(_ menu: NSMenu) {
    menu.removeAllItems()
    let ask = NSMenuItem(title: "Ask Tandem…  ⌥Space", action: #selector(askTandem), keyEquivalent: "")
    ask.target = self
    menu.addItem(ask)
    menu.addItem(.separator())
    let marks = inkEngine.marks
    let heading = NSMenuItem(
      title: marks.isEmpty ? "No marks on screen" : "Marks on screen", action: nil, keyEquivalent: "")
    heading.isEnabled = false
    menu.addItem(heading)
    for mark in marks {
      let words = mark.text.map { " “\($0.prefix(40))”" } ?? ""
      let entry = NSMenuItem(
        title: "Clear #\(mark.id) \(mark.shape)\(words)", action: #selector(clearOne(_:)), keyEquivalent: "")
      entry.target = self
      entry.tag = mark.id
      menu.addItem(entry)
    }
    if marks.count > 1 {
      let all = NSMenuItem(title: "Clear all marks", action: #selector(clearAll), keyEquivalent: "")
      all.target = self
      menu.addItem(all)
    }
    menu.addItem(.separator())
    let stop = NSMenuItem(
      title: "Stop agent  ⌘⇧.", action: session.active ? #selector(stopAgent) : nil, keyEquivalent: "")
    stop.target = self
    stop.isEnabled = session.active
    menu.addItem(stop)
  }

  @objc private func clearOne(_ sender: NSMenuItem) { _ = inkEngine.clear(id: sender.tag) }
  @objc private func clearAll() { _ = inkEngine.clear(id: nil) }
  @objc private func stopAgent() { requestStop("button") }
  @objc private func askTandem() { launcher.summon() }
}

let menuBar = MenuBar()

// MARK: - Utilities & App Launching

func pause(_ seconds: Double) throws {
  let end = Date().addingTimeInterval(seconds)
  while Date() < end {
    if stopRequested() { throw Stopped() }
    pointer.renew()
    Thread.sleep(forTimeInterval: min(0.05, max(0, end.timeIntervalSinceNow)))
  }
}

func openApp(_ name: String) -> String? {
  let workspace = NSWorkspace.shared
  let roots = [
    "/Applications", "/System/Applications", "/System/Applications/Utilities",
    NSHomeDirectory() + "/Applications",
  ]
  let url =
    workspace.urlForApplication(withBundleIdentifier: name)
    ?? roots.map { URL(fileURLWithPath: $0).appendingPathComponent(name + ".app") }
      .first { FileManager.default.fileExists(atPath: $0.path) }
  guard let url else { return "no-such-app" }
  let done = DispatchSemaphore(value: 0)
  var failure: String?
  workspace.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration()) { _, error in
    failure = error?.localizedDescription
    done.signal()
  }
  done.wait()
  return failure
}

func status(for step: [String: Any]) -> String {
  switch step["kind"] as? String ?? "" {
  case "click": step["button"] as? String == "middle" ? "Middle-clicking" : "Clicking"
  case "move": "Moving"
  case "speed": "Setting pace"
  case "angle": "Tilting cursor"
  case "drag": "Dragging"
  case "scroll": "Scrolling"
  case "type": "Typing"
  case "press": "Pressing keys"
  case "open": "Opening \((step["app"] as? String ?? "").prefix(24))"
  case "wait": "Waiting"
  case "ink", "raster": "Drawing"
  case "clear": "Clearing ink"
  case "pill": "Moving the pill"
  case "hold": "Holding \(step["button"] != nil ? "the mouse" : "keys")"
  case "release": "Letting go"
  case "hotkey": "Pressing a shortcut"
  case "confirm": "\((step["label"] as? String ?? "Continue").prefix(24))?"
  default: "Working"
  }
}

// MARK: - Requests & Command Execution

func info() -> [String: Any] {
  let front = NSWorkspace.shared.frontmostApplication
  let p = pointer.isHeld ? pointer.agentLocation : pointerLocation()
  let answer: [String: Any] = [
    "displays": displays().map {
      [
        "id": $0.id, "x": $0.bounds.minX, "y": $0.bounds.minY,
        "width": $0.bounds.width, "height": $0.bounds.height, "main": $0.main,
      ] as [String: Any]
    },
    "front": front.map { ["pid": $0.processIdentifier, "name": $0.localizedName ?? ""] as [String: Any] } as Any,
    "pointer": ["x": p.x, "y": p.y],
    "accessibility": AXIsProcessTrusted(),
    "screenRecording": CGPreflightScreenCaptureAccess(),
    "ink": onMain { inkEngine.marks.map(\.json) },
    "heldModifiers": held.modifierNames,
    "monotonicSeconds": ProcessInfo.processInfo.systemUptime,
  ]
  return userInputMonitor.idleMs().map { answer.merging(["userIdleMs": $0]) { a, _ in a } } ?? answer
}

func run(step: [String: Any]) throws -> [String: Any] {
  let kind = step["kind"] as? String ?? ""
  func done(_ detail: Any? = nil) -> [String: Any] {
    detail.map { ["status": "done", "detail": $0] } ?? ["status": "done"]
  }
  switch kind {
  case "click":
    let button: CGMouseButton =
      switch step["button"] as? String {
      case "right": .right
      case "middle": .center
      default: .left
      }
    try click(at: point(step["at"]), button: button, count: step["count"] as? Int ?? 1)
  case "move":
    guard let at = point(step["at"]) else { return ["status": "failed", "detail": "bad-step"] }
    let preset = (step["preset"] as? String).flatMap(MoveSpeedPreset.init(rawValue:))
    try glide(
      to: at,
      relativeX: step["relativeX"] as? Bool ?? false,
      relativeY: step["relativeY"] as? Bool ?? false,
      preset: preset,
      speed: step["speed"] as? Double,
      ms: step["ms"] as? Double)
  case "speed":
    guard let raw = step["preset"] as? String, let preset = MoveSpeedPreset(rawValue: raw) else {
      return ["status": "failed", "detail": "bad-step"]
    }
    currentSpeedPreset = preset
  case "angle":
    let degrees = step["degrees"] as? Double ?? 0
    onMain { cursorEngine.setAngle(degrees) }
  case "drag":
    guard let from = point(step["from"]), let to = point(step["to"]) else {
      return ["status": "failed", "detail": "bad-step"]
    }
    try drag(from: from, to: to)
  case "scroll":
    try scroll(
      at: point(step["at"]),
      dx: Int32(step["dx"] as? Int ?? 0),
      dy: Int32(step["dy"] as? Int ?? 0),
      pixels: step["pixels"] as? Bool ?? false)
  case "type":
    try type(step["text"] as? String ?? "")
  case "press":
    try press(keyCode: CGKeyCode(step["keyCode"] as? Int ?? 0), flags: UInt64(step["flags"] as? Int ?? 0))
  case "open":
    notePosted()
    if let failure = openApp(step["app"] as? String ?? "") { return ["status": "failed", "detail": failure] }
  case "wait":
    try pause(step["seconds"] as? Double ?? 0)
  case "ink":
    notePosted()
    let points = (step["points"] as? [Any] ?? []).compactMap(point)
    let id = onMain { inkEngine.add(step, points: points) }
    return done(id)
  case "raster":
    notePosted()
    let points = (step["points"] as? [Any] ?? []).compactMap(point)
    onMain { inkEngine.addRaster(step, points: points) }
  case "hold":
    let button: CGMouseButton? =
      switch step["button"] as? String {
      case "left": .left
      case "right": .right
      case "middle": .center
      default: nil
      }
    try hold(
      button: button,
      keyCode: (step["keyCode"] as? Int).map { CGKeyCode($0) },
      flags: UInt64(step["flags"] as? Int ?? 0))
  case "release":
    releaseHeld()
  case "hotkey":
    guard let shortcut = PrivateAPI.shared.symbolicHotKey(Int32(step["id"] as? Int ?? 0)) else {
      return ["status": "failed", "detail": "hotkey-off"]
    }
    try press(keyCode: shortcut.key, flags: shortcut.flags)
  case "confirm":
    if step["cancel"] as? Bool == true {
      confirmPill.cancel()
      return done("review cancelled")
    }
    guard let at = point(step["at"]) else { return ["status": "failed", "detail": "bad-step"] }
    let label = step["label"] as? String ?? "continue"
    let outcome = try confirmPill.run(at: at, seconds: step["seconds"] as? Double ?? 1, label: label)
    switch outcome {
    case .continuedByTab: return done("user pressed Tab to continue")
    case .elapsed: return done("review interval elapsed")
    case .cancelled: return done("review cancelled")
    case .stopped: throw Stopped()
    }
  case "pill":
    let at = point(step["at"])
    onMain { launcher.place(at: at) }
  case "clear":
    let id = step["id"] as? Int
    let name = step["name"] as? String
    if !onMain({ inkEngine.clear(id: id, name: name) }) { return ["status": "failed", "detail": "no-such-mark"] }
  default:
    return ["status": "failed", "detail": "bad-step"]
  }
  return done()
}

/// The window a click or mark lands in, looked up before the click can close it.
private func windowActedOn(by step: [String: Any]) -> CGWindowID? {
  switch step["kind"] as? String {
  case "click": windowUnder(point(step["at"]) ?? (pointer.isHeld ? pointer.agentLocation : pointerLocation()))
  case "ink":
    (step["points"] as? [Any])?.lazy.compactMap(point).first.flatMap {
      let size = (width: step["width"] as? Double ?? 0, height: step["height"] as? Double ?? 0)
      return windowUnder(CGPoint(x: $0.x + size.width / 2, y: $0.y + size.height / 2))
    }
  default: nil
  }
}

func act(_ steps: [[String: Any]], generation: Int, line: Int) -> [String: Any] {
  stopSignal.begin(generation: generation, line: line)
  // Pointer stays borrowed across the turn (not released between batches/flushes); only released on
  // Session.finish or immediate user physical mouse takeover.
  defer {
    if !held.isEmpty { releaseHeld() }
    pointerPassthrough.endClickThrough()
  }
  var results: [[String: Any]] = []
  let inSession = onMain { launcher.sessionVoice }
  firstPostedAt = nil
  func output() -> [String: Any] {
    firstPostedAt.map { ["results": results, "postedAt": $0] } ?? ["results": results]
  }
  func stopped() -> [String: Any] { output().merging(["stopped": stopSignal.current ?? "button"]) { a, _ in a } }
  for step in steps {
    if stopRequested() { return stopped() }
    pointer.renew()
    DispatchQueue.main.async { session.say(status(for: step)) }
    do {
      let window = inSession ? windowActedOn(by: step) : nil
      let started = Date()
      var result = try run(step: step)
      result["ms"] = Int(Date().timeIntervalSince(started) * 1000)
      if let window { result["windowId"] = Int(window) }
      results.append(result)
      if result["status"] as? String != "done" {
        let failed =
          step["kind"] as? String == "open"
          ? "Couldn't open \((step["app"] as? String ?? "").prefix(24))" : "Couldn't do that"
        DispatchQueue.main.async { session.say(failed) }
        break
      }
    } catch is Stopped {
      return stopped()
    } catch {
      results.append(["status": "failed", "detail": error.localizedDescription])
      break
    }
  }
  return output()
}

private let tandemOps: Set<String> = [
  "read_screen", "act_element", "list_windows", "manage_window", "list_tabs", "manage_tab",
]

func handle(_ line: RequestLines.Line) async {
  guard let data = line.text.data(using: .utf8),
    let request = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
  else { return reply(["ok": false, "error": "bad-request"]) }
  let id = request["id"] ?? NSNull()
  func answer(_ body: [String: Any]) { reply(body.merging(["id": id, "ok": true]) { a, _ in a }) }
  switch request["op"] as? String {
  case "info":
    answer(info())
  case "capture":
    let quiet = request["quiet"] as? Bool ?? false
    if !quiet { onMain { session.begin("Looking") } }
    defer { if !quiet { DispatchQueue.main.async { session.end() } } }
    do {
      let rect = (request["rect"] as? [String: Any]).flatMap { r -> CGRect? in
        guard let x = r["x"] as? Double, let y = r["y"] as? Double, let w = r["width"] as? Double,
          let h = r["height"] as? Double
        else { return nil }
        return CGRect(x: x, y: y, width: w, height: h)
      }
      let frame = try await captureEngine.capture(
        display: CGDirectDisplayID(request["display"] as? Int ?? 0),
        width: request["width"] as? Int ?? 0,
        height: request["height"] as? Int ?? 0,
        jpeg: request["jpeg"] as? Bool ?? false,
        rect: rect)
      answer(["data": frame.data, "capturedAt": frame.capturedAt])
    } catch {
      reply(["id": id, "ok": false, "error": error.localizedDescription])
    }
  case "act":
    let steps = request["steps"] as? [[String: Any]] ?? []
    onMain { session.begin(steps.first.map { status(for: $0) } ?? "Working") }
    defer { DispatchQueue.main.async { session.end() } }
    answer(act(steps, generation: request["generation"] as? Int ?? 0, line: line.number))
  case "pointer-home":
    pointer.release()
    answer([:])
  case "launcher":
    onMain { launcher.summon() }
    answer([:])
  case "status":
    let working = request["working"] as? Bool ?? false
    let text = request["text"] as? String ?? (working ? "Thinking" : "Done")
    onMain { session.track(working: working, text: text) }
    answer([:])
  case "notice":
    let text = request["text"] as? String ?? ""
    onMain { session.notice(text) }
    answer([:])
  case "reply":
    let text = request["text"] as? String ?? ""
    onMain { launcher.agentAnswered(text) }
    answer([:])
  case "speak":
    let text = request["text"] as? String ?? ""
    let turn = request["turn"] as? Int
    onMain { launcher.speak(text, turn: turn) }
    answer([:])
  case "play":
    // Kokoro's reply audio, one sentence or clause at a time; `first` cuts off what was playing.
    let pcm = Data(base64Encoded: request["pcm"] as? String ?? "") ?? Data()
    let rate = request["rate"] as? Double ?? 24_000
    let first = request["first"] as? Bool ?? false
    let turn = request["turn"] as? Int
    onMain {
      if first {
        launcher.hush(by: .next)
        if let turn { replyPlayer.begin(turn) }
      }
      replyPlayer.play(pcm, rate: rate, first: first)
    }
    answer([:])
  case "reply-end":
    replyPlayer.end(request["turn"] as? Int ?? 0, cut: request["cut"] as? Bool ?? false) {
      launcher.hush(by: .stop)
    }
    answer([:])
  case "answer":
    let name = request["name"] as? String ?? "answer"
    let text = request["text"] as? String ?? ""
    onMain { inkEngine.answer(text, name: name, below: launcher.replyAnchor, on: activeDisplay().id) }
    answer([:])
  case "reader":
    let title = request["title"] as? String ?? ""
    let text = request["text"] as? String ?? ""
    let anchor = CardAnchor(request["anchor"])
    onMain { readerPanel.show(title: title, text: text, anchor: anchor) }
    answer([:])
  case "card":
    guard let card = request["card"] as? [String: Any], let cardId = card["id"] as? String,
      let content = cardContent(card), let anchor = CardAnchor(card["anchor"])
    else { return reply(["id": id, "ok": false, "error": "bad-card"]) }
    onMain { tandemCards.show(content, id: cardId, anchor: anchor) }
    answer([:])
  case "card-clear":
    let cardId = request["cardId"] as? String ?? ""
    onMain { tandemCards.clear(cardId) }
    answer([:])
  case "voice":
    let careful = request["careful"] as? Bool ?? false
    let realtime = request["realtime"] as? Bool ?? false
    onMain {
      launcher.carefulVoice = careful
      launcher.realtimeVoice = realtime
      let session = request["session"] as? Bool ?? false
      if launcher.sessionVoice && !session { tandemCards.clearAll() }
      launcher.cancelsEcho = session && request["aloud"] as? Bool ?? false
      launcher.sessionVoice = session
      launcher.voiceProvider = request["provider"] as? String ?? "apple"
    }
    answer([:])
  case "session-pill":
    onMain {
      launcher.sessionMood.asking = request["asking"] as? Bool ?? false
    }
    answer([:])
  case "live-session":
    guard let grant = request["grant"] as? [String: Any], let config = LiveVoiceSessionConfig(grant) else {
      return reply(["id": id, "ok": false, "error": "bad-grant"])
    }
    onMain { launcher.liveSession(config) }
    answer([:])
  case "live-unavailable":
    let message = request["message"] as? String ?? ""
    onMain { launcher.liveUnavailable(message) }
    answer([:])
  case "live-result":
    let callId = request["callId"] as? String ?? ""
    let summary = request["summary"] as? String ?? ""
    onMain { launcher.liveResult(callId: callId, summary: summary) }
    answer([:])
  case "listening":
    let on = request["on"] as? Bool ?? false
    let sleeping = request["sleeping"] as? Bool ?? false
    if let listening = onMain({ launcher.setListening(on, sleeping: sleeping) }) {
      answer(["listening": listening])
    } else {
      answer([:])
    }
  case "stream":
    let fps = min(max(request["fps"] as? Int ?? 0, 0), 2)
    frameStreamer.configure(fps: fps)
    onMain { launcher.streamFps = fps }
    answer([:])
  case "ack":
    if let utteranceId = request["utterance"] as? String, let rev = request["rev"] as? Int {
      onMain { launcher.acked(id: utteranceId, rev: rev) }
    }
    answer([:])
  case let op? where tandemOps.contains(op):
    let writes = !["read_screen", "list_windows", "list_tabs"].contains(op)
    onMain { session.begin(writes ? "Working" : "Looking") }
    defer { DispatchQueue.main.async { session.end() } }
    if writes { stopSignal.begin(generation: request["generation"] as? Int ?? 0, line: line.number) }
    answer(tandemRequest(op, request))
  case "cursor":
    let prefs = CursorPrefs(style: request["style"] as? String, color: request["color"] as? String)
    onMain { cursorEngine.setLook(prefs) }
    answer([:])
  default:
    reply(["id": id, "ok": false, "error": "unknown-op"])
  }
}

// MARK: - Main

@main
struct DesktopControlHelper {
  static func main() {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    _ = PrivateAPI.shared
    _ = KeyboardLayout.shared
    pointerPassthrough.install()
    userInputMonitor.install()
    globalHotkeys.registerSummon()
    missionControlMonitor.start()
    _ = screenLockWatch
    NotificationCenter.default.addObserver(
      forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main
    ) { _ in
      cursorEngine.rebuild()
      inkEngine.rebuild()
      tandemCards.screensChanged()
    }
    NotificationCenter.default.addObserver(
      forName: NSTextInputContext.keyboardSelectionDidChangeNotification, object: nil, queue: .main
    ) { _ in
      KeyboardLayout.shared.rebuild()
    }
    menuBar.refresh()
    replyPlayer.turn.over = { id, cut in
      var event: [String: Any] = ["event": "reply-over"]
      event["turn"] = id
      event["cut"] = cut?.rawValue
      reply(event)
    }

    let lines = RequestLines(stopping: stopSignal) { request in
      DispatchQueue.main.async { launcher.callLine(request) }
    }
    Thread.detachNewThread {
      while let line = readLine() { lines.add(line) }
      // The server is gone, and a batch it left running must not keep the call.
      DispatchQueue.main.async { launcher.call.close() }
      lines.close()
    }
    Thread.detachNewThread {
      while let line = lines.next() {
        let finished = DispatchSemaphore(value: 0)
        Task.detached {
          await handle(line)
          finished.signal()
        }
        finished.wait()
      }
      frameStreamer.setListening(false)
      captureEngine.stopStream()
      pointer.release()
      DispatchQueue.main.async { exit(0) }
    }
    app.run()
  }
}
