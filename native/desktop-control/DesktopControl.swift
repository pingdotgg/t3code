// t3-desktop-control: the long-running macOS helper behind TruHub's desktop control tools.
// One JSON request per stdin line, one JSON reply per stdout line, echoing the request's "id".
// All points are global display points, top-left origin (the CGDisplayBounds space).
//
//   {"id":1,"op":"info"}                         -> displays, front app, pointer, permissions, ink
//   {"id":2,"op":"capture","display":ID,"width":W,"height":H,"jpeg"?:true,"quiet"?:true,"rect"?:{x,y,width,height}}
//                                                -> {"data":"<base64>"}; rect is in the display's points
//   {"id":3,"op":"act","steps":[...]}             -> {"results":[{"status":"done"|"failed","detail"?,"ms"}],"stopped"?:REASON}
//   {"id":4,"op":"launcher"}                      -> opens the pill's composer (Launcher.swift)
//   {"id":5,"op":"status","working":B,"text":T}   -> the agent's turn: working, or over with a last word
//   {"id":6,"op":"reply","text":T}               -> the agent's answer so far, typed out under the pill
//
// Lines without an "id" are events. {"event":"stop","reason":"escape"|"button"|"shortcut"} means the
// user stopped the agent: Escape twice, the pill's Stop button, or Control-Option-Escape. A running
// batch ends at once; the server ends the agent's turn. {"event":"prompt","text":T} is a request the
// user typed or said into the pill; a batch it lands in ends with "stopped":"steer".
// {"event":"opened"} and {"event":"closed"} mean the user opened or closed the pill; frames of
// the screen run in between.
//
// While a batch runs the helper borrows the real pointer, as OpenAI Skydive does: it hides the
// cursor, moves the hidden pointer to each target, posts ordinary HID events, and at the end of the
// batch puts the pointer back where the user's own movements left it. A drawn agent cursor and the
// ink live in click-through overlay panels, which screenshots include on purpose.

import AppKit
import ApplicationServices
import Carbon.HIToolbox
import ScreenCaptureKit

// "TRUHUB" in field 42 (kCGEventSourceUserData) marks every event this helper posts.
let eventTag: Int64 = 0x5452_5548_5542
let escapeKeyCode: CGKeyCode = 53

// MARK: - Output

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

// MARK: - Geometry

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

// Cocoa's global space has its origin at the bottom-left of the primary display.
func cocoaPoint(_ p: CGPoint) -> NSPoint {
  NSPoint(x: p.x, y: CGDisplayBounds(CGMainDisplayID()).height - p.y)
}

func pointerLocation() -> CGPoint { CGEvent(source: nil)?.location ?? .zero }

func point(_ value: Any?) -> CGPoint? {
  guard let d = value as? [String: Any], let x = d["x"] as? Double, let y = d["y"] as? Double
  else { return nil }
  return CGPoint(x: x, y: y)
}

// MARK: - Private calls (resolved at runtime; a missing symbol only leaves the cursor visible)

typealias MainConnectionID = @convention(c) () -> Int32
typealias SetConnectionProperty = @convention(c) (Int32, Int32, CFString, CFTypeRef) -> Int32
let privateHandle = dlopen(nil, RTLD_NOW)
let mainConnectionID = dlsym(privateHandle, "CGSMainConnectionID").map {
  unsafeBitCast($0, to: MainConnectionID.self)
}
let setConnectionProperty = dlsym(privateHandle, "CGSSetConnectionProperty").map {
  unsafeBitCast($0, to: SetConnectionProperty.self)
}

func setsCursorInBackground(_ on: Bool) {
  guard let mainConnectionID, let setConnectionProperty else { return }
  let cid = mainConnectionID()
  _ = setConnectionProperty(cid, cid, "SetsCursorInBackground" as CFString, NSNumber(value: on ? 1 : 0))
}

// MARK: - Pointer borrowing

final class Pointer {
  private let lock = NSLock()
  private var held = false
  private var hidden = false
  private var parked = CGPoint.zero
  private var userDelta = CGPoint.zero
  private var heartbeat = Date()

  // A hidden cursor is a lease: if the batch stops renewing it for a second (a hang), show it.
  private lazy var watchdog: DispatchSourceTimer = {
    let timer = DispatchSource.makeTimerSource(queue: DispatchQueue(label: "t3.desktop.watchdog"))
    timer.schedule(deadline: .now(), repeating: 0.25)
    timer.setEventHandler { [weak self] in self?.expireLease() }
    timer.resume()
    return timer
  }()

  var isHeld: Bool { lock.withLock { held } }

  func renew() { lock.withLock { heartbeat = Date() } }

  func take() {
    _ = watchdog
    lock.withLock {
      guard !held else { return }
      held = true
      parked = pointerLocation()
      userDelta = .zero
      heartbeat = Date()
    }
    hide()
  }

  func addUserDelta(dx: Double, dy: Double) {
    lock.withLock {
      guard held else { return }
      userDelta.x += dx
      userDelta.y += dy
    }
  }

  func release() {
    let target: CGPoint? = lock.withLock {
      guard held else { return nil }
      held = false
      return CGPoint(x: parked.x + userDelta.x, y: parked.y + userDelta.y)
    }
    if let target { warp(clampToDisplays(target)) }
    show()
  }

  func warp(_ p: CGPoint) {
    let source = CGEventSource(stateID: .combinedSessionState)
    let previous = source?.localEventsSuppressionInterval
    source?.localEventsSuppressionInterval = 0
    CGWarpMouseCursorPosition(p)
    if let previous { source?.localEventsSuppressionInterval = previous }
  }

  private func hide() {
    let shouldHide = lock.withLock { () -> Bool in
      guard !hidden else { return false }
      hidden = true
      return true
    }
    guard shouldHide else { return }
    setsCursorInBackground(true)
    CGDisplayHideCursor(CGMainDisplayID())
  }

  private func show() {
    let shouldShow = lock.withLock { () -> Bool in
      guard hidden else { return false }
      hidden = false
      return true
    }
    guard shouldShow else { return }
    CGDisplayShowCursor(CGMainDisplayID())
    setsCursorInBackground(false)
  }

  private func expireLease() {
    let expired = lock.withLock { hidden && Date().timeIntervalSince(heartbeat) > 1 }
    if expired { show() }
  }

  private func clampToDisplays(_ p: CGPoint) -> CGPoint {
    let all = displays()
    if all.contains(where: { $0.bounds.contains(p) }) { return p }
    guard let nearest = all.min(by: { distance(p, $0.bounds) < distance(p, $1.bounds) }) else { return p }
    let b = nearest.bounds
    return CGPoint(x: min(max(p.x, b.minX), b.maxX - 1), y: min(max(p.y, b.minY), b.maxY - 1))
  }

  private func distance(_ p: CGPoint, _ r: CGRect) -> Double {
    let dx = max(r.minX - p.x, 0, p.x - r.maxX)
    let dy = max(r.minY - p.y, 0, p.y - r.maxY)
    return dx * dx + dy * dy
  }
}

let pointer = Pointer()

// The user's own mouse keeps moving the (hidden) pointer during a batch; we track those moves so the
// hand-back lands where the user put it. The same tap hears Escape. Our own events carry the tag.
var userTap: CFMachPort?
var lastEscape = Date.distantPast

func installUserTap() {
  let types: [CGEventType] = [
    .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .keyDown, .flagsChanged,
  ]
  let mask = types.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
  userTap = CGEvent.tapCreate(
    tap: .cgSessionEventTap, place: .tailAppendEventTap, options: .listenOnly,
    eventsOfInterest: mask,
    callback: { _, type, event, _ in
      if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        if let userTap { CGEvent.tapEnable(tap: userTap, enable: true) }
      } else if event.getIntegerValueField(.eventSourceUserData) != eventTag {
        if type == .flagsChanged {
          summonGesture.flagsChanged(event)
        } else if type == .keyDown {
          if event.getIntegerValueField(.keyboardEventKeycode) == Int64(escapeKeyCode),
            event.getIntegerValueField(.keyboardEventAutorepeat) == 0
          {
            if Date().timeIntervalSince(lastEscape) < 0.5 { requestStop("escape") }
            lastEscape = Date()
          }
        } else {
          pointer.addUserDelta(
            dx: event.getDoubleValueField(.mouseEventDeltaX),
            dy: event.getDoubleValueField(.mouseEventDeltaY))
        }
      }
      return Unmanaged.passUnretained(event)
    }, userInfo: nil)
  guard let userTap else { return }
  let source = CFMachPortCreateRunLoopSource(nil, userTap, 0)
  CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
  CGEvent.tapEnable(tap: userTap, enable: true)
}

// MARK: - Stopping

/// The stop the user asked for, read by the request thread between and during steps.
final class StopSignal {
  private let lock = NSLock()
  private var reason: String?
  var current: String? { lock.withLock { reason } }
  func set(_ why: String) { lock.withLock { if reason == nil { reason = why } } }
  func clear() { lock.withLock { reason = nil } }
}

let stopSignal = StopSignal()

/// Main thread only. Does nothing unless the agent is at work, so Escape stays Escape otherwise.
func requestStop(_ why: String) {
  guard session.active else { return }
  stopSignal.set(why)
  reply(["event": "stop", "reason": why])
  session.finish("Stopped")
}

/// Control-Option-Escape, held only while the agent is at work.
final class Hotkey {
  private var ref: EventHotKeyRef?
  private var installed = false

  func register() {
    if !installed {
      var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
      InstallEventHandler(
        GetApplicationEventTarget(), { _, _, _ in requestStop("shortcut"); return noErr }, 1, &spec, nil, nil)
      installed = true
    }
    guard ref == nil else { return }
    RegisterEventHotKey(
      UInt32(kVK_Escape), UInt32(controlKey | optionKey), EventHotKeyID(signature: 0x5452_5548, id: 1),
      GetApplicationEventTarget(), 0, &ref)
  }

  func unregister() {
    if let ref { UnregisterEventHotKey(ref) }
    ref = nil
  }
}

/// The agent is at work from its first request until its turn ends, as the server reports with
/// "status". A caller with no turn to report falls back to a quiet period. Main thread only.
final class Session {
  private(set) var active = false
  private var running = 0
  private var tracked = false
  private var idle: DispatchWorkItem?
  private let hotkey = Hotkey()
  private static let quiet: TimeInterval = 20

  /// A batch or capture is in progress; read from the request thread.
  var busy: Bool { onMain { running > 0 } }

  func begin(_ status: String) {
    idle?.cancel()
    running += 1
    start()
    launcher.agentWorking(status)
  }

  func say(_ status: String) { if active { launcher.say(status) } }

  func end() {
    running = max(0, running - 1)
    guard active, running == 0 else { return }
    if tracked {
      launcher.say("Thinking")
      return
    }
    let item = DispatchWorkItem { [weak self] in self?.finish("Done") }
    idle = item
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.quiet, execute: item)
  }

  /// The server's word on the agent's turn.
  func track(working: Bool, text: String) {
    if working {
      tracked = true
      idle?.cancel()
      start()
      launcher.agentWorking(running > 0 ? text : "Thinking")
    } else {
      finish(text)
    }
  }

  func finish(_ word: String) {
    idle?.cancel()
    tracked = false
    guard active else {
      launcher.agentFinished(word)
      return
    }
    active = false
    hotkey.unregister()
    overlay.hideCursor()
    launcher.agentFinished(word)
    menuBar.refresh()
  }

  private func start() {
    guard !active else { return }
    active = true
    hotkey.register()
    menuBar.refresh()
  }
}

let session = Session()

// MARK: - Overlay: agent cursor and ink

struct Mark {
  let id: Int
  let shape: String
  let points: [CGPoint]
  let radius: Double
  let size: CGSize
  let text: String?
  /// "#rrggbb" as asked for; nil is the default.
  let color: String?
  let background: String?
  /// The agent's name for it; a new mark with the same name replaces it.
  let name: String?
  /// An arc's ends, in degrees clockwise from 3 o'clock.
  let start: Double?
  let end: Double?
  let stroke: Double?
  let fontSize: Double?
  let font: String?
  let bold: Bool
  let wrap: Double?
  let corner: Double?
  /// It draws in over this long from when it was added, as if by hand.
  let born: CFTimeInterval
  let duration: CFTimeInterval

  init(id: Int, step: [String: Any], points: [CGPoint]) {
    self.id = id
    self.points = points
    shape = step["shape"] as? String ?? ""
    radius = step["radius"] as? Double ?? 0
    size = CGSize(width: step["width"] as? Double ?? 0, height: step["height"] as? Double ?? 0)
    text = step["text"] as? String
    color = step["color"] as? String
    background = step["background"] as? String
    name = step["name"] as? String
    start = step["start"] as? Double
    end = step["end"] as? Double
    stroke = step["stroke"] as? Double
    fontSize = step["size"] as? Double
    font = step["font"] as? String
    bold = step["bold"] as? Bool ?? false
    wrap = step["wrap"] as? Double
    corner = step["corner"] as? Double
    born = CACurrentMediaTime()
    duration = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? 0 : Mark.drawTime(
      shape: shape, points: points, radius: radius, size: size, text: text, start: start, end: end)
  }

  /// About as long as a quick hand takes: strokes at 1400 points a second, words at 70 letters.
  private static func drawTime(
    shape: String, points: [CGPoint], radius: Double, size: CGSize, text: String?, start: Double?, end: Double?
  ) -> CFTimeInterval {
    let length: Double =
      switch shape {
      case "line", "arrow", "polyline": pathLength(points)
      case "circle": 2 * .pi * radius
      case "arc": abs((end ?? 0) - (start ?? 0)) / 180 * .pi * radius
      case "rect", "highlight": 2 * (size.width + size.height)
      default: 0
      }
    if length > 0 { return min(0.7, max(0.18, length / 1400)) }
    if let text, !text.isEmpty { return min(1.2, max(0.15, Double(text.count) / 70)) }
    return 0.18
  }

  func progress(at now: CFTimeInterval) -> Double {
    duration <= 0 ? 1 : min(1, max(0, (now - born) / duration))
  }

  var json: [String: Any] {
    var out: [String: Any] = [
      "id": id, "shape": shape, "points": points.map { ["x": $0.x, "y": $0.y] },
    ]
    if shape == "circle" || shape == "arc" { out["radius"] = radius }
    if ["highlight", "rect", "platter"].contains(shape) { out["width"] = size.width; out["height"] = size.height }
    let optional: [String: Any?] = [
      "text": text, "color": color, "background": background, "name": name, "start": start, "end": end,
      "stroke": stroke, "size": fontSize, "font": font, "bold": bold ? true : nil, "wrap": wrap, "corner": corner,
    ]
    for (key, value) in optional { if let value { out[key] = value } }
    return out
  }
}

func pathLength(_ points: [CGPoint]) -> Double {
  zip(points, points.dropFirst()).reduce(0) { $0 + hypot($1.1.x - $1.0.x, $1.1.y - $1.0.y) }
}

/// The first `t` of a path's length.
func partialPath(_ points: [CGPoint], _ t: Double) -> [CGPoint] {
  guard t < 1, points.count > 1 else { return points }
  var left = pathLength(points) * t
  var out = [points[0]]
  for (a, b) in zip(points, points.dropFirst()) {
    let step = hypot(b.x - a.x, b.y - a.y)
    if left >= step {
      out.append(b)
      left -= step
      continue
    }
    let f = step == 0 ? 0 : left / step
    out.append(CGPoint(x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f))
    break
  }
  return out
}

// TruHub's mark blue, #4d8eff.
let inkColor = NSColor(srgbRed: 0x4D / 255, green: 0x8E / 255, blue: 0xFF / 255, alpha: 1)

func color(hex: String?) -> NSColor? {
  guard let hex, hex.hasPrefix("#"), hex.count == 7, let value = UInt32(hex.dropFirst(), radix: 16) else { return nil }
  return NSColor(
    srgbRed: CGFloat((value >> 16) & 0xFF) / 255, green: CGFloat((value >> 8) & 0xFF) / 255,
    blue: CGFloat(value & 0xFF) / 255, alpha: 1)
}

/// Black or white, whichever reads better on `background`.
func contrasting(_ background: NSColor) -> NSColor {
  guard let c = background.usingColorSpace(.sRGB) else { return .white }
  let luminance = 0.2126 * c.redComponent + 0.7152 * c.greenComponent + 0.0722 * c.blueComponent
  return luminance > 0.6 ? .black : .white
}

func overlayPanel(frame: NSRect, levelOffset: Int) -> NSPanel {
  let panel = NSPanel(
    contentRect: frame, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
  panel.isOpaque = false
  panel.backgroundColor = .clear
  panel.hasShadow = false
  panel.ignoresMouseEvents = true
  panel.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.popUpMenuWindow)) + levelOffset)
  panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
  return panel
}

final class InkView: NSView {
  var origin = CGPoint.zero
  var marks: [Mark] = []
  override var isFlipped: Bool { true }

  override func draw(_ dirtyRect: NSRect) {
    let now = CACurrentMediaTime()
    for mark in marks { draw(mark, mark.progress(at: now)) }
  }

  private func local(_ p: CGPoint) -> NSPoint { NSPoint(x: p.x - origin.x, y: p.y - origin.y) }

  private func stroke(_ points: [CGPoint], width: CGFloat, closed: Bool = false) {
    guard let first = points.first else { return }
    let path = NSBezierPath()
    path.move(to: local(first))
    for p in points.dropFirst() { path.line(to: local(p)) }
    if closed { path.close() }
    path.lineWidth = width
    path.lineCapStyle = .round
    path.lineJoinStyle = .round
    path.stroke()
  }

  private func draw(_ mark: Mark, _ t: Double) {
    let ink = color(hex: mark.color) ?? inkColor
    ink.setStroke()
    ink.setFill()
    let width = CGFloat(mark.stroke ?? 4)
    switch mark.shape {
    case "circle", "arc":
      let c = local(mark.points[0])
      let from = (mark.start ?? -90) * .pi / 180
      let to = (mark.end ?? 270) * .pi / 180
      let path = NSBezierPath()
      let steps = max(8, Int(abs(to - from) * mark.radius / 4))
      for i in 0...steps {
        let a = from + (to - from) * t * Double(i) / Double(steps)
        let p = NSPoint(x: c.x + mark.radius * cos(a), y: c.y + mark.radius * sin(a))
        if i == 0 { path.move(to: p) } else { path.line(to: p) }
      }
      path.lineWidth = width
      path.lineCapStyle = .round
      path.stroke()
    case "line", "polyline":
      stroke(partialPath(mark.points, t), width: width)
    case "arrow":
      stroke(partialPath(mark.points, t), width: width)
      guard t >= 1 else { break }
      let a = local(mark.points[0])
      let b = local(mark.points[1])
      let path = NSBezierPath()
      let angle = atan2(b.y - a.y, b.x - a.x)
      let head = 18 * max(1, width / 4)
      for side in [2.6, -2.6] {
        path.move(to: b)
        path.line(to: NSPoint(x: b.x + head * cos(angle + side), y: b.y + head * sin(angle + side)))
      }
      path.lineWidth = width
      path.lineCapStyle = .round
      path.stroke()
    case "rect", "highlight":
      let o = mark.points[0]
      let corners = [
        o, CGPoint(x: o.x + mark.size.width, y: o.y), CGPoint(x: o.x + mark.size.width, y: o.y + mark.size.height),
        CGPoint(x: o.x, y: o.y + mark.size.height), o,
      ]
      if mark.shape == "highlight" {
        ink.withAlphaComponent(0.18 * t).setFill()
        NSBezierPath(roundedRect: NSRect(origin: local(o), size: mark.size), xRadius: 6, yRadius: 6).fill()
        ink.setStroke()
      }
      if t >= 1 && mark.shape == "highlight" {
        let border = NSBezierPath(roundedRect: NSRect(origin: local(o), size: mark.size), xRadius: 6, yRadius: 6)
        border.lineWidth = CGFloat(mark.stroke ?? 3)
        border.stroke()
      } else {
        stroke(partialPath(corners, t), width: CGFloat(mark.stroke ?? (mark.shape == "highlight" ? 3 : 4)))
      }
    case "platter":
      let rect = NSRect(origin: local(mark.points[0]), size: mark.size)
      let r = CGFloat(mark.corner ?? 14)
      let shape = NSBezierPath(roundedRect: rect, xRadius: r, yRadius: r)
      (color(hex: mark.background) ?? srgb(0x101116, 0.88)).withAlphaComponent(
        (color(hex: mark.background) == nil ? 0.88 : 1) * t
      ).setFill()
      shape.fill()
      srgb(0xFFFFFF, 0.14 * t).setStroke()
      let rim = NSBezierPath(roundedRect: rect.insetBy(dx: 0.5, dy: 0.5), xRadius: r, yRadius: r)
      rim.lineWidth = 1
      rim.stroke()
    case "point":
      let c = local(mark.points[0])
      NSBezierPath(ovalIn: NSRect(x: c.x - 6, y: c.y - 6, width: 12, height: 12)).fill()
      let ring = NSBezierPath(ovalIn: NSRect(x: c.x - 14, y: c.y - 14, width: 28, height: 28))
      ring.lineWidth = 3
      ring.stroke()
      if let text = mark.text {
        let box = color(hex: mark.background) ?? ink
        label(typed(text, t), at: NSPoint(x: c.x + 18, y: c.y - 14), box: box, words: contrasting(box))
      }
    case "text":
      guard let text = mark.text.map({ typed($0, t) }), !text.isEmpty else { break }
      let box = color(hex: mark.background)
      let words = color(hex: mark.color)
      switch (words, box) {
      case (nil, nil): label(text, at: local(mark.points[0]))
      case (let words?, nil): label(text, at: local(mark.points[0]), box: nil, words: words)
      case (_, let box?): label(text, at: local(mark.points[0]), box: box, words: words ?? contrasting(box))
      }
    case "label":
      guard let text = mark.text.map({ typed($0, t) }), !text.isEmpty else { break }
      richLabel(text, mark: mark, at: local(mark.points[0]))
    default:
      break
    }
  }

  private func typed(_ text: String, _ t: Double) -> String {
    t >= 1 ? text : String(text.prefix(Int((Double(text.count) * t).rounded(.up))))
  }

  /// Words in any size and font: white with a soft shadow unless coloured, in a box with "on".
  private func richLabel(_ text: String, mark: Mark, at topLeft: NSPoint) {
    let size = CGFloat(mark.fontSize ?? 15)
    var font = mark.font.flatMap { NSFont(name: $0, size: size) } ?? NSFont.systemFont(ofSize: size, weight: mark.bold ? .bold : .medium)
    if mark.bold && mark.font != nil { font = NSFontManager.shared.convert(font, toHaveTrait: .boldFontMask) }
    let box = color(hex: mark.background)
    let words = color(hex: mark.color) ?? (box.map(contrasting) ?? .white)
    var attributes: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: words]
    if box == nil {
      let shadow = NSShadow()
      shadow.shadowColor = contrasting(words).withAlphaComponent(0.75)
      shadow.shadowBlurRadius = 3
      shadow.shadowOffset = .zero
      attributes[.shadow] = shadow
    }
    let string = NSAttributedString(string: text, attributes: attributes)
    let limit = mark.wrap.map { CGFloat($0) } ?? 10_000
    let bounds = string.boundingRect(
      with: NSSize(width: limit, height: 10_000), options: [.usesLineFragmentOrigin, .usesFontLeading])
    let pad: (x: CGFloat, y: CGFloat) = box == nil ? (0, 0) : (size * 0.55, size * 0.3)
    if let box {
      box.setFill()
      NSBezierPath(
        roundedRect: NSRect(x: topLeft.x, y: topLeft.y, width: ceil(bounds.width) + pad.x * 2, height: ceil(bounds.height) + pad.y * 2),
        xRadius: min(10, size * 0.45), yRadius: min(10, size * 0.45)
      ).fill()
    }
    string.draw(
      with: NSRect(x: topLeft.x + pad.x, y: topLeft.y + pad.y, width: limit, height: ceil(bounds.height) + 2),
      options: [.usesLineFragmentOrigin, .usesFontLeading])
  }
}

/// Words in a box; with no box, an outline in the opposite tone keeps them readable on anything.
func label(_ text: String, at topLeft: NSPoint, box: NSColor? = inkColor, words: NSColor = .white) {
  let attributes: [NSAttributedString.Key: Any] = [
    .font: NSFont.boldSystemFont(ofSize: 15), .foregroundColor: words,
  ]
  let size = (text as NSString).size(withAttributes: attributes)
  let rect = NSRect(x: topLeft.x, y: topLeft.y, width: size.width + 16, height: size.height + 8)
  if let box {
    box.setFill()
    NSBezierPath(roundedRect: rect, xRadius: 6, yRadius: 6).fill()
  } else {
    // Outline first, then the words on top, so the stroke never eats into the letters.
    var outline = attributes
    outline[.strokeColor] = contrasting(words)
    outline[.strokeWidth] = 6
    (text as NSString).draw(at: NSPoint(x: rect.minX + 8, y: rect.minY + 4), withAttributes: outline)
  }
  (text as NSString).draw(at: NSPoint(x: rect.minX + 8, y: rect.minY + 4), withAttributes: attributes)
}

// MARK: - Agent cursor

func srgb(_ hex: UInt32, _ alpha: CGFloat = 1) -> NSColor {
  NSColor(
    srgbRed: CGFloat(hex >> 16 & 0xFF) / 255, green: CGFloat(hex >> 8 & 0xFF) / 255,
    blue: CGFloat(hex & 0xFF) / 255, alpha: alpha)
}

let truhubBlue = srgb(0x4D8EFF)

/// The swept-wing dart, in a 24-point sprite whose hotspot is (2.5, 2.5), top-left origin.
let dartPath: CGPath = {
  let path = CGMutablePath()
  path.move(to: CGPoint(x: 3.75, y: 2.35))
  path.addQuadCurve(to: CGPoint(x: 18.20, y: 10.90), control: CGPoint(x: 11.40, y: 6.10))
  path.addCurve(to: CGPoint(x: 17.70, y: 13.90), control1: CGPoint(x: 19.60, y: 11.75), control2: CGPoint(x: 19.30, y: 13.75))
  path.addQuadCurve(to: CGPoint(x: 11.30, y: 14.40), control: CGPoint(x: 14.40, y: 14.10))
  path.addCurve(to: CGPoint(x: 9.75, y: 15.55), control1: CGPoint(x: 10.60, y: 14.46), control2: CGPoint(x: 10.05, y: 14.90))
  path.addQuadCurve(to: CGPoint(x: 7.00, y: 20.80), control: CGPoint(x: 8.50, y: 18.10))
  path.addCurve(to: CGPoint(x: 4.05, y: 20.25), control1: CGPoint(x: 6.25, y: 22.20), control2: CGPoint(x: 4.35, y: 21.85))
  path.addQuadCurve(to: CGPoint(x: 2.35, y: 3.75), control: CGPoint(x: 3.10, y: 12.10))
  path.addCurve(to: CGPoint(x: 3.75, y: 2.35), control1: CGPoint(x: 2.20, y: 2.25), control2: CGPoint(x: 2.25, y: 2.20))
  path.closeSubpath()
  return path
}()

func shape(_ path: CGPath, fill: NSColor? = nil, stroke: NSColor? = nil, width: CGFloat = 0) -> CAShapeLayer {
  let layer = CAShapeLayer()
  layer.path = path
  layer.fillColor = fill?.cgColor
  layer.strokeColor = stroke?.cgColor
  layer.lineWidth = width
  layer.lineJoin = .round
  layer.lineCap = .round
  return layer
}

/// The dart drawn as the spec's stack: dark hairline, white halo, blue sheen, inner bevel.
func dartLayer(scale: CGFloat = 1, halo: CGFloat = 3.5) -> CALayer {
  var transform = CGAffineTransform(scaleX: scale, y: scale)
  let path = dartPath.copy(using: &transform) ?? dartPath
  let box = CALayer()
  box.frame = CGRect(x: 0, y: 0, width: 24 * scale, height: 24 * scale)
  box.addSublayer(shape(path, stroke: srgb(0x0A0D14, 0.22), width: halo + 1))
  box.addSublayer(shape(path, stroke: .white, width: halo))
  let sheen = CAGradientLayer()
  sheen.frame = box.bounds
  sheen.colors = [srgb(0x5E9BFF).cgColor, srgb(0x3678F2).cgColor]
  sheen.startPoint = CGPoint(x: 0.15, y: 0.05)
  sheen.endPoint = CGPoint(x: 0.85, y: 0.95)
  sheen.mask = shape(path, fill: .black)
  box.addSublayer(sheen)
  let bevel = shape(path, stroke: NSColor(white: 1, alpha: 0.22), width: 1)
  bevel.mask = shape(path, fill: .black)
  box.addSublayer(bevel)
  return box
}

func timing(_ a: Float, _ b: Float, _ c: Float, _ d: Float) -> CAMediaTimingFunction {
  CAMediaTimingFunction(controlPoints: a, b, c, d)
}

/// The agent's pointer, after Skydive's: a tailless dart that leans into its glide, presses down and
/// rings on a click, grips on a drag and turns into a caret to type. Every motion is a one-shot
/// animation; at rest nothing repaints.
final class CursorView: NSView {
  static let size = NSSize(width: 280, height: 96)
  static let hotspot = CGPoint(x: 28, y: 28)

  private let body = CALayer()
  private let dart = dartLayer()
  private let echoes = [dartLayer(), dartLayer()]
  private let caret = CALayer()
  private let grip = CALayer()
  private let captionBox = CALayer()
  private let captionText = CATextLayer()
  private var angle: CGFloat = 0
  private var last: (point: CGPoint, time: TimeInterval)?
  private var lastPulse: TimeInterval = 0
  private(set) var typing = false
  private var reduceMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }
  // AppKit sets the layer's isGeometryFlipped from this, overriding one set by hand.
  override var isFlipped: Bool { true }

  override init(frame: NSRect) {
    super.init(frame: frame)
    layer = CALayer()
    wantsLayer = true
    let hot = Self.hotspot

    for (index, echo) in echoes.enumerated() {
      echo.anchorPoint = CGPoint(x: 2.5 / 24, y: 2.5 / 24)
      echo.position = hot
      echo.opacity = 0
      echo.setValue(index, forKey: "echo")
      layer?.addSublayer(echo)
    }

    body.frame = CGRect(x: 0, y: 0, width: 24, height: 24)
    body.anchorPoint = CGPoint(x: 2.5 / 24, y: 2.5 / 24)
    body.position = hot
    body.shadowColor = NSColor.black.cgColor
    body.shadowOpacity = 0.34
    body.shadowOffset = CGSize(width: 0, height: 2)
    body.shadowRadius = 4
    body.shadowPath = dartPath
    body.addSublayer(dart)
    layer?.addSublayer(body)

    let bar = CGMutablePath()
    bar.addRoundedRect(in: CGRect(x: -1, y: -9, width: 2, height: 18), cornerWidth: 1, cornerHeight: 1)
    bar.addRoundedRect(in: CGRect(x: -3, y: -9.75, width: 6, height: 1.5), cornerWidth: 0.75, cornerHeight: 0.75)
    bar.addRoundedRect(in: CGRect(x: -3, y: 8.25, width: 6, height: 1.5), cornerWidth: 0.75, cornerHeight: 0.75)
    caret.frame = CGRect(origin: hot, size: .zero)
    caret.shadowColor = NSColor.black.cgColor
    caret.shadowOpacity = 0.28
    caret.shadowOffset = CGSize(width: 0, height: 1)
    caret.shadowRadius = 1.5
    caret.addSublayer(shape(bar, stroke: srgb(0x0A0D14, 0.22), width: 4))
    caret.addSublayer(shape(bar, stroke: .white, width: 3))
    caret.addSublayer(shape(bar, fill: truhubBlue))
    let pip = dartLayer(scale: 0.45, halo: 2.5)
    pip.frame.origin = CGPoint(x: 6, y: 6)
    caret.addSublayer(pip)
    caret.opacity = 0
    layer?.addSublayer(caret)

    let ring = CGMutablePath()
    ring.addEllipse(in: CGRect(x: -5.5, y: -5.5, width: 11, height: 11))
    let dot = CGMutablePath()
    dot.addEllipse(in: CGRect(x: -1.5, y: -1.5, width: 3, height: 3))
    grip.frame = CGRect(origin: hot, size: .zero)
    grip.addSublayer(shape(ring, stroke: .white, width: 2.75))
    grip.addSublayer(shape(ring, stroke: truhubBlue, width: 1.5))
    grip.addSublayer(shape(dot, fill: truhubBlue))
    grip.opacity = 0
    layer?.insertSublayer(grip, below: body)

    captionBox.backgroundColor = srgb(0x121318, 0.9).cgColor
    captionBox.cornerRadius = 11
    captionBox.borderColor = NSColor(white: 1, alpha: 0.12).cgColor
    captionBox.borderWidth = 1
    captionBox.shadowColor = NSColor.black.cgColor
    captionBox.shadowOpacity = 0.28
    captionBox.shadowOffset = CGSize(width: 0, height: 2)
    captionBox.shadowRadius = 3
    let bullet = CALayer()
    bullet.frame = CGRect(x: 8, y: 8.5, width: 5, height: 5)
    bullet.cornerRadius = 2.5
    bullet.backgroundColor = truhubBlue.cgColor
    captionBox.addSublayer(bullet)
    captionText.font = NSFont.systemFont(ofSize: 11, weight: .medium)
    captionText.fontSize = 11
    captionText.foregroundColor = srgb(0xF5F7FA).cgColor
    captionText.truncationMode = .end
    captionText.contentsScale = 2
    captionBox.addSublayer(captionText)
    captionBox.isHidden = true
    layer?.addSublayer(captionBox)
  }
  required init?(coder: NSCoder) { fatalError() }

  override func viewDidChangeBackingProperties() {
    super.viewDidChangeBackingProperties()
    let scale = window?.backingScaleFactor ?? 2
    captionText.contentsScale = scale
    layer?.sublayers?.forEach { $0.contentsScale = scale }
  }

  /// Quiet changes: no implicit animation unless one is asked for.
  private func still(_ change: () -> Void) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    change()
    CATransaction.commit()
  }

  private func animate(
    _ target: CALayer, _ key: String, from: Any?, to: Any, ms: Double, curve: CAMediaTimingFunction,
    delay: Double = 0
  ) {
    let animation = CABasicAnimation(keyPath: key)
    animation.fromValue = from ?? target.presentation()?.value(forKeyPath: key)
    animation.toValue = to
    animation.duration = ms / 1000
    animation.timingFunction = curve
    if delay > 0 {
      animation.beginTime = CACurrentMediaTime() + delay
      animation.fillMode = .backwards
    }
    target.add(animation, forKey: key)
    still { target.setValue(to, forKeyPath: key) }
  }

  var caption: String? {
    didSet {
      guard caption != oldValue else { return }
      still {
        guard let caption, !caption.isEmpty else { captionBox.isHidden = true; return }
        let attributes: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 11, weight: .medium)]
        let width = min(180, ceil((caption as NSString).size(withAttributes: attributes).width) + 8 + 5 + 5 + 9)
        captionBox.frame = CGRect(x: Self.hotspot.x + 18, y: Self.hotspot.y + 18, width: width, height: 22)
        captionText.frame = CGRect(x: 18, y: 4, width: width - 18 - 9, height: 15)
        captionText.string = caption
        captionBox.isHidden = false
      }
      captionBox.add(CATransition(), forKey: "fade")
    }
  }

  func appear() {
    last = nil
    if reduceMotion {
      animate(body, "opacity", from: 0, to: 1, ms: 140, curve: timing(0.2, 0, 0.2, 1))
      return
    }
    still { body.opacity = 1 }
    animate(body, "transform.scale", from: 0.7, to: 1, ms: 180, curve: timing(0.22, 1.28, 0.36, 1))
    animate(body, "opacity", from: 0, to: 1, ms: 180, curve: timing(0.2, 0, 0.2, 1))
    burst(from: 2, to: 11, width: 1.25, color: truhubBlue.withAlphaComponent(0.5), halo: false, ms: 220)
  }

  func disappear(then done: @escaping () -> Void) {
    CATransaction.begin()
    CATransaction.setCompletionBlock(done)
    if !reduceMotion {
      animate(body, "transform.scale", from: nil, to: 0.78, ms: 160, curve: timing(0.4, 0, 1, 1))
    }
    animate(body, "opacity", from: nil, to: 0, ms: 160, curve: timing(0.4, 0, 1, 1))
    animate(caret, "opacity", from: nil, to: 0, ms: 160, curve: timing(0.4, 0, 1, 1))
    CATransaction.commit()
    typing = false
    caption = nil
  }

  /// One step of a glide: lean into the motion, and leave a faint wake when it is fast.
  func moved(to tip: CGPoint) {
    let now = CACurrentMediaTime()
    defer { last = (tip, now) }
    guard let last, now > last.time, !reduceMotion, !typing else { return }
    let dx = tip.x - last.point.x
    let dy = tip.y - last.point.y
    let speed = hypot(dx, dy) / (now - last.time)
    let limit = CGFloat.pi / 15
    let target = max(-limit, min(limit, atan2(dy, dx) - 0.98)) * min(1, speed / 900)
    angle += (target - angle) * 0.25
    let fast = speed > 600
    let unit = speed > 0 ? CGPoint(x: dx / hypot(dx, dy), y: dy / hypot(dx, dy)) : .zero
    still {
      body.setAffineTransform(CGAffineTransform(rotationAngle: angle).scaledBy(x: bodyScale, y: bodyScale))
      for (index, echo) in echoes.enumerated() {
        let back = CGFloat(index + 1) * 5
        echo.position = CGPoint(x: Self.hotspot.x - unit.x * back, y: Self.hotspot.y - unit.y * back)
        echo.setAffineTransform(CGAffineTransform(rotationAngle: angle).scaledBy(x: 1 - 0.06 * CGFloat(index + 1), y: 1 - 0.06 * CGFloat(index + 1)))
        echo.opacity = fast ? (index == 0 ? 0.2 : 0.09) : 0
      }
    }
  }

  private var bodyScale: CGFloat = 1

  /// The glide arrived: straighten up and let the wake go.
  func settle() {
    last = nil
    guard angle != 0 || echoes.contains(where: { $0.opacity > 0 }) else { return }
    angle = 0
    let curve = timing(0.16, 1, 0.3, 1)
    animate(body, "transform", from: nil, to: CATransform3DMakeScale(bodyScale, bodyScale, 1), ms: 140, curve: curve)
    for echo in echoes { animate(echo, "opacity", from: nil, to: 0, ms: 140, curve: curve) }
  }

  func press(down: Bool, right: Bool = false, second: Bool = false) {
    if down {
      if !reduceMotion {
        bodyScale = 0.88
        animate(body, "transform", from: nil, to: CATransform3DMakeScale(0.88, 0.88, 1), ms: 70, curve: timing(0.2, 0, 0, 1))
      }
      burst(from: 3, to: second ? 13 : 16, width: 1.75, color: right ? srgb(0x8AB4FF) : truhubBlue, halo: true, ms: 260, dashed: right)
      if !second { contactDot() }
    } else if !reduceMotion {
      bodyScale = 1
      animate(body, "transform", from: nil, to: CATransform3DIdentity, ms: 130, curve: timing(0.22, 1.2, 0.36, 1))
    }
  }

  func gripping(_ on: Bool) {
    if on {
      bodyScale = 0.92
      let lean = reduceMotion ? CATransform3DMakeScale(0.92, 0.92, 1)
        : CATransform3DRotate(CATransform3DMakeScale(0.92, 0.92, 1), -CGFloat.pi / 45, 0, 0, 1)
      animate(body, "transform", from: nil, to: lean, ms: 80, curve: timing(0.2, 0, 0, 1))
      still { grip.setAffineTransform(.identity) }
      animate(grip, "opacity", from: 0, to: 1, ms: 80, curve: timing(0.2, 0, 0, 1))
    } else {
      bodyScale = 1
      let curve = timing(0.16, 1, 0.3, 1)
      animate(body, "transform", from: nil, to: CATransform3DIdentity, ms: 140, curve: curve)
      animate(grip, "transform.scale", from: 1, to: 10 / 5.5, ms: 140, curve: curve)
      animate(grip, "opacity", from: 1, to: 0, ms: 140, curve: curve)
    }
  }

  func typing(_ on: Bool) {
    guard on != typing else { return }
    typing = on
    let curve = timing(0.2, 0, 0.2, 1)
    animate(caret, "opacity", from: nil, to: on ? 1 : 0, ms: 140, curve: curve)
    animate(body, "opacity", from: nil, to: on ? 0 : 1, ms: 140, curve: curve)
  }

  /// A typed character flashes the caret, at most every 120 ms.
  func keystroke() {
    let now = CACurrentMediaTime()
    guard typing, now - lastPulse >= 0.12, let fill = caret.sublayers?[2] as? CAShapeLayer else { return }
    lastPulse = now
    animate(fill, "fillColor", from: srgb(0x74ACFF).cgColor, to: truhubBlue.cgColor, ms: 100, curve: timing(0.2, 0, 0.2, 1))
  }

  private func contactDot() {
    let dot = CGMutablePath()
    dot.addEllipse(in: CGRect(x: -2, y: -2, width: 4, height: 4))
    let layer = shape(dot, fill: truhubBlue)
    layer.position = Self.hotspot
    self.layer?.insertSublayer(layer, below: body)
    CATransaction.begin()
    CATransaction.setCompletionBlock { layer.removeFromSuperlayer() }
    animate(layer, "opacity", from: 1, to: 0, ms: 260, curve: timing(0.16, 1, 0.3, 1))
    CATransaction.commit()
  }

  private func burst(
    from: CGFloat, to: CGFloat, width: CGFloat, color: NSColor, halo: Bool, ms: Double, dashed: Bool = false
  ) {
    let circle = CGMutablePath()
    circle.addEllipse(in: CGRect(x: -1, y: -1, width: 2, height: 2))
    let ring = CALayer()
    ring.position = Self.hotspot
    if halo { ring.addSublayer(shape(circle, stroke: .white, width: 3.5 / to)) }
    let line = shape(circle, stroke: color, width: width / to)
    if dashed { line.lineDashPattern = [NSNumber(value: 4 / to), NSNumber(value: 3 / to)] }
    ring.addSublayer(line)
    layer?.insertSublayer(ring, below: body)
    let curve = timing(0.16, 1, 0.3, 1)
    CATransaction.begin()
    CATransaction.setCompletionBlock { ring.removeFromSuperlayer() }
    animate(ring, "transform.scale", from: from, to: to, ms: ms, curve: curve)
    animate(ring, "opacity", from: 0.95, to: 0, ms: ms, curve: curve)
    CATransaction.commit()
  }
}

final class Overlay {
  private var inkPanels: [(display: CGDirectDisplayID, panel: NSPanel, view: InkView)] = []
  private var cursorPanel: NSPanel?
  let cursorView = CursorView(frame: NSRect(origin: .zero, size: CursorView.size))
  private(set) var marks: [Mark] = []
  private var nextId = 1
  private var cursorTip: CGPoint?
  private var cursorShown = false

  func rebuild() {
    inkPanels.forEach { $0.panel.orderOut(nil) }
    inkPanels = displays().map { display in
      let frame = NSRect(
        origin: cocoaPoint(CGPoint(x: display.bounds.minX, y: display.bounds.maxY)), size: display.bounds.size)
      let panel = overlayPanel(frame: frame, levelOffset: 1)
      let view = InkView(frame: NSRect(origin: .zero, size: frame.size))
      view.origin = display.bounds.origin
      panel.contentView = view
      return (display.id, panel, view)
    }
    redrawInk()
    if let cursorTip, cursorShown { placeCursor(at: cursorTip) }
  }

  func add(_ step: [String: Any], points: [CGPoint]) -> Int {
    let mark = Mark(id: nextId, step: step, points: points)
    nextId += 1
    if let name = mark.name, let index = marks.firstIndex(where: { $0.name == name }) {
      marks[index] = mark
    } else {
      marks.append(mark)
    }
    redrawInk()
    animate()
    return mark.id
  }

  func clear(id: Int?, name: String? = nil) -> Bool {
    let before = marks.count
    marks.removeAll { (id == nil && name == nil) || $0.id == id || (name != nil && $0.name == name) }
    redrawInk()
    return (id == nil && name == nil) || marks.count < before
  }

  private var drawing: Timer?

  /// Redraws while a new mark draws in, then stops.
  private func animate() {
    guard drawing == nil else { return }
    drawing = Timer.scheduledTimer(withTimeInterval: 1.0 / 60, repeats: true) { [weak self] _ in
      guard let self else { return }
      let now = CACurrentMediaTime()
      for entry in inkPanels { entry.view.needsDisplay = true }
      if marks.allSatisfy({ $0.progress(at: now) >= 1 }) {
        drawing?.invalidate()
        drawing = nil
      }
    }
  }

  private func redrawInk() {
    if inkPanels.isEmpty && !marks.isEmpty { rebuild(); return }
    for entry in inkPanels {
      entry.view.marks = marks
      entry.view.needsDisplay = true
      if marks.isEmpty { entry.panel.orderOut(nil) } else { entry.panel.orderFrontRegardless() }
    }
    menuBar.refresh()
  }

  func placeCursor(at tip: CGPoint, caption: String? = nil, keepCaption: Bool = true) {
    cursorTip = tip
    if !keepCaption || caption != nil { cursorView.caption = caption }
    let panel = cursorPanel ?? {
      let panel = overlayPanel(frame: NSRect(origin: .zero, size: CursorView.size), levelOffset: 2)
      panel.contentView = cursorView
      cursorPanel = panel
      return panel
    }()
    let corner = cocoaPoint(tip)
    let hot = CursorView.hotspot
    panel.setFrameOrigin(NSPoint(x: corner.x - hot.x, y: corner.y - (CursorView.size.height - hot.y)))
    if !cursorShown {
      cursorShown = true
      panel.orderFrontRegardless()
      cursorView.appear()
    } else {
      cursorView.moved(to: tip)
    }
  }

  func hideCursor() {
    guard cursorShown, let panel = cursorPanel else { return }
    cursorShown = false
    cursorView.disappear { [weak self] in
      if self?.cursorShown == false { panel.orderOut(nil) }
    }
  }
}

let overlay = Overlay()

// MARK: - Menu bar: the marks on screen, clearing them, and Stop

final class MenuBar: NSObject, NSMenuDelegate {
  private var item: NSStatusItem?
  private lazy var icon: NSImage? = {
    let image = NSImage(data: Data(markSVG.utf8))
    image?.size = NSSize(width: 15, height: 15)
    image?.isTemplate = true
    return image
  }()

  /// Shown while desktop control is on, which is while this helper runs. Main thread only.
  func refresh() {
    let count = overlay.marks.count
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
    let ask = NSMenuItem(title: "Ask Tandem…  ⌃ then ⇧⇧", action: #selector(askTruHub), keyEquivalent: "")
    ask.target = self
    menu.addItem(ask)
    menu.addItem(.separator())
    let marks = overlay.marks
    let heading = NSMenuItem(
      title: marks.isEmpty ? "No marks on screen" : "Marks on screen", action: nil, keyEquivalent: "")
    heading.isEnabled = false
    menu.addItem(heading)
    for mark in marks {
      let words = mark.text.map { " “\($0.prefix(40))”" } ?? ""
      let entry = NSMenuItem(title: "Clear #\(mark.id) \(mark.shape)\(words)", action: #selector(clearOne(_:)), keyEquivalent: "")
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
    let stop = NSMenuItem(title: "Stop agent  ⌃⌥Esc", action: session.active ? #selector(stopAgent) : nil, keyEquivalent: "")
    stop.target = self
    stop.isEnabled = session.active
    menu.addItem(stop)
  }

  @objc private func clearOne(_ sender: NSMenuItem) { _ = overlay.clear(id: sender.tag) }
  @objc private func clearAll() { _ = overlay.clear(id: nil) }
  @objc private func stopAgent() { requestStop("button") }
  @objc private func askTruHub() { launcher.summon() }
}

let menuBar = MenuBar()

/// Two to four words for the pill.
func status(for step: [String: Any]) -> String {
  switch step["kind"] as? String ?? "" {
  case "click": step["button"] as? String == "middle" ? "Middle-clicking" : "Clicking"
  case "move": "Moving"
  case "drag": "Dragging"
  case "scroll": "Scrolling"
  case "type": "Typing"
  case "press": "Pressing keys"
  case "open": "Opening \((step["app"] as? String ?? "").prefix(24))"
  case "wait": "Waiting"
  case "ink": "Drawing"
  case "clear": "Clearing ink"
  case "pill": "Moving the pill"
  case "hold": "Holding \(step["button"] != nil ? "the mouse" : "keys")"
  case "release": "Letting go"
  case "hotkey": "Pressing a shortcut"
  case "confirm": "\((step["label"] as? String ?? "Continue").prefix(24))?"
  default: "Working"
  }
}

// MARK: - Input

func post(_ event: CGEvent?) {
  guard let event else { return }
  event.setIntegerValueField(.eventSourceUserData, value: eventTag)
  event.post(tap: .cghidEventTap)
}

/// Keys go to the front app; while the user types in the pill, which then holds the keyboard, they
/// go straight to that app's process instead, as Skydive's do.
func postKey(_ event: CGEvent?) {
  guard let event else { return }
  let target = onMain { launcher.hasKeyboard ? NSWorkspace.shared.frontmostApplication?.processIdentifier : nil }
  guard let target, target != getpid() else { return post(event) }
  event.setIntegerValueField(.eventSourceUserData, value: eventTag)
  event.postToPid(target)
}

let eventSource = CGEventSource(stateID: .privateState)

struct Stopped: Error {}

func stopRequested() -> Bool { stopSignal.current != nil }

func pause(_ seconds: Double) throws {
  let end = Date().addingTimeInterval(seconds)
  while Date() < end {
    if stopRequested() { throw Stopped() }
    pointer.renew()
    Thread.sleep(forTimeInterval: min(0.05, max(0, end.timeIntervalSinceNow)))
  }
}

func smoothstep(_ t: Double) -> Double { t * t * (3 - 2 * t) }

// Skydive's "balanced" pace: a 600-point move takes 600/5200 s, shorter moves a little longer per point.
func moveDuration(_ distance: Double) -> Double {
  distance < 1 ? 0 : log1p(distance / 100) * 600 / log(7) / 5200
}

/// What `hold` keeps down until `release` or the end of the batch. Request thread only.
final class Held {
  var button: CGMouseButton?
  var keys: [CGKeyCode] = []
  var flags: UInt64 = 0
  var isEmpty: Bool { button == nil && keys.isEmpty && flags == 0 }
}

let held = Held()
let modifierKeys: [(flag: UInt64, key: CGKeyCode)] = [
  (0x100000, 55), (0x20000, 56), (0x40000, 59), (0x80000, 58), (0x800000, 63),
]

func mouseTypes(_ button: CGMouseButton) -> (down: CGEventType, up: CGEventType, dragged: CGEventType) {
  switch button {
  case .left: (.leftMouseDown, .leftMouseUp, .leftMouseDragged)
  case .right: (.rightMouseDown, .rightMouseUp, .rightMouseDragged)
  default: (.otherMouseDown, .otherMouseUp, .otherMouseDragged)
  }
}

func hold(button: CGMouseButton?, keyCode: CGKeyCode?, flags: UInt64) {
  if let button {
    if held.button != nil { return }
    held.button = button
    let p = pointerLocation()
    DispatchQueue.main.async { overlay.cursorView.gripping(true) }
    let event = CGEvent(mouseEventSource: eventSource, mouseType: mouseTypes(button).down, mouseCursorPosition: p, mouseButton: button)
    event?.flags = CGEventFlags(rawValue: held.flags)
    post(event)
    return
  }
  for (flag, key) in modifierKeys where flags & flag != 0 && held.flags & flag == 0 {
    held.flags |= flag
    let event = CGEvent(keyboardEventSource: eventSource, virtualKey: key, keyDown: true)
    event?.flags = CGEventFlags(rawValue: held.flags)
    postKey(event)
  }
  if let keyCode, !held.keys.contains(keyCode) {
    held.keys.append(keyCode)
    let event = CGEvent(keyboardEventSource: eventSource, virtualKey: keyCode, keyDown: true)
    event?.flags = CGEventFlags(rawValue: held.flags)
    postKey(event)
  }
}

func releaseHeld() {
  for key in held.keys.reversed() {
    let event = CGEvent(keyboardEventSource: eventSource, virtualKey: key, keyDown: false)
    event?.flags = CGEventFlags(rawValue: held.flags)
    postKey(event)
  }
  held.keys = []
  if let button = held.button {
    held.button = nil
    let event = CGEvent(
      mouseEventSource: eventSource, mouseType: mouseTypes(button).up, mouseCursorPosition: pointerLocation(),
      mouseButton: button)
    event?.flags = CGEventFlags(rawValue: held.flags)
    post(event)
    DispatchQueue.main.async { overlay.cursorView.gripping(false) }
  }
  for (flag, key) in modifierKeys.reversed() where held.flags & flag != 0 {
    held.flags &= ~flag
    let event = CGEvent(keyboardEventSource: eventSource, virtualKey: key, keyDown: false)
    event?.flags = CGEventFlags(rawValue: held.flags)
    postKey(event)
  }
}

/// macOS's system shortcuts, as the user has them set; nil when one is off or has no keys.
let systemShortcut: (Int32) -> (key: CGKeyCode, flags: UInt64)? = {
  typealias Value = @convention(c) (
    Int32, UnsafeMutablePointer<UInt16>, UnsafeMutablePointer<UInt16>, UnsafeMutablePointer<UInt32>
  ) -> Int32
  typealias Enabled = @convention(c) (Int32) -> Bool
  let skyLight = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW)
  guard let valueSymbol = dlsym(skyLight, "CGSGetSymbolicHotKeyValue"),
    let enabledSymbol = dlsym(skyLight, "CGSIsSymbolicHotKeyEnabled")
  else { return { _ in nil } }
  let value = unsafeBitCast(valueSymbol, to: Value.self)
  let enabled = unsafeBitCast(enabledSymbol, to: Enabled.self)
  return { id in
    var character: UInt16 = 0
    var code: UInt16 = 0
    var modifiers: UInt32 = 0
    guard enabled(id), value(id, &character, &code, &modifiers) == 0, code != 0xFFFF else { return nil }
    return (CGKeyCode(code), UInt64(modifiers))
  }
}()

func glide(
  to target: CGPoint, caption: String?, dragging: CGMouseButton? = nil, duration chosen: Double? = nil
) throws {
  let button = dragging ?? held.button
  let start = pointerLocation()
  let duration = chosen ?? moveDuration(hypot(target.x - start.x, target.y - start.y))
  let type: CGEventType = button.map { mouseTypes($0).dragged } ?? .mouseMoved
  let begun = Date()
  var done = false
  onMain { overlay.placeCursor(at: start, caption: caption, keepCaption: false) }
  while !done {
    if stopRequested() { throw Stopped() }
    let elapsed = Date().timeIntervalSince(begun)
    let t = duration == 0 ? 1 : min(1, elapsed / duration)
    done = t >= 1
    let s = smoothstep(t)
    let p = CGPoint(x: start.x + (target.x - start.x) * s, y: start.y + (target.y - start.y) * s)
    if button == nil { pointer.warp(p) }
    let event = CGEvent(mouseEventSource: eventSource, mouseType: type, mouseCursorPosition: p, mouseButton: button ?? .left)
    if held.flags != 0 { event?.flags = CGEventFlags(rawValue: held.flags) }
    post(event)
    DispatchQueue.main.async { overlay.placeCursor(at: p) }
    pointer.renew()
    if !done { Thread.sleep(forTimeInterval: 0.008) }
  }
  DispatchQueue.main.async { overlay.cursorView.settle() }
}

func click(at p: CGPoint, button: CGMouseButton, count: Int) throws {
  try glide(to: p, caption: nil)
  let (down, up, _) = mouseTypes(button)
  for state in 1...count {
    for type in [down, up] {
      let pressed = type == down
      DispatchQueue.main.async {
        overlay.cursorView.press(down: pressed, right: button == .right, second: state > 1)
      }
      let event = CGEvent(mouseEventSource: eventSource, mouseType: type, mouseCursorPosition: p, mouseButton: button)
      event?.setIntegerValueField(.mouseEventClickState, value: Int64(state))
      if held.flags != 0 { event?.flags = CGEventFlags(rawValue: held.flags) }
      post(event)
      Thread.sleep(forTimeInterval: state < count && !pressed ? 0.07 : 0.01)
    }
  }
}

func drag(from a: CGPoint, to b: CGPoint) throws {
  try glide(to: a, caption: nil)
  DispatchQueue.main.async { overlay.cursorView.gripping(true) }
  post(CGEvent(mouseEventSource: eventSource, mouseType: .leftMouseDown, mouseCursorPosition: a, mouseButton: .left))
  Thread.sleep(forTimeInterval: 0.05)
  defer { DispatchQueue.main.async { overlay.cursorView.gripping(false) } }
  try glide(to: b, caption: nil, dragging: .left)
  post(CGEvent(mouseEventSource: eventSource, mouseType: .leftMouseUp, mouseCursorPosition: b, mouseButton: .left))
}

func scroll(at p: CGPoint?, dx: Int32, dy: Int32) throws {
  if let p { try glide(to: p, caption: nil) }
  post(CGEvent(scrollWheelEvent2Source: eventSource, units: .line, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0))
}

func type(_ text: String) throws {
  DispatchQueue.main.async { overlay.cursorView.typing(true) }
  defer { DispatchQueue.main.async { overlay.cursorView.typing(false) } }
  for character in text {
    DispatchQueue.main.async { overlay.cursorView.keystroke() }
    if stopRequested() { throw Stopped() }
    let units = Array(String(character).utf16)
    for down in [true, false] {
      let event = CGEvent(keyboardEventSource: eventSource, virtualKey: 0, keyDown: down)
      event?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
      postKey(event)
    }
    Thread.sleep(forTimeInterval: 0.004)
    pointer.renew()
  }
}

func press(keyCode: CGKeyCode, flags: UInt64) {
  for down in [true, false] {
    let event = CGEvent(keyboardEventSource: eventSource, virtualKey: keyCode, keyDown: down)
    event?.flags = CGEventFlags(rawValue: flags | held.flags)
    postKey(event)
    Thread.sleep(forTimeInterval: 0.01)
  }
}

func openApp(_ name: String) -> String? {
  let workspace = NSWorkspace.shared
  let roots = ["/Applications", "/System/Applications", "/System/Applications/Utilities",
               NSHomeDirectory() + "/Applications"]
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

// MARK: - Requests

func info() -> [String: Any] {
  let front = NSWorkspace.shared.frontmostApplication
  let p = pointerLocation()
  return [
    "displays": displays().map {
      ["id": $0.id, "x": $0.bounds.minX, "y": $0.bounds.minY, "width": $0.bounds.width,
       "height": $0.bounds.height, "main": $0.main] as [String: Any]
    },
    "front": front.map { ["pid": $0.processIdentifier, "name": $0.localizedName ?? ""] as [String: Any] } as Any,
    "pointer": ["x": p.x, "y": p.y],
    "accessibility": AXIsProcessTrusted(),
    "screenRecording": CGPreflightScreenCaptureAccess(),
    "ink": onMain { overlay.marks.map(\.json) },
  ]
}

func capture(display id: CGDirectDisplayID, width: Int, height: Int, jpeg: Bool, rect: CGRect?) async throws
  -> String
{
  let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
  guard let display = content.displays.first(where: { $0.displayID == id }) else {
    throw NSError(domain: "t3", code: 1, userInfo: [NSLocalizedDescriptionKey: "no-such-display"])
  }
  let pillWindow = onMain { launcher.windowNumber }
  let hidden = content.windows.filter { pillWindow != 0 && $0.windowID == CGWindowID(pillWindow) }
  let configuration = SCStreamConfiguration()
  configuration.width = width
  configuration.height = height
  configuration.showsCursor = false
  if let rect { configuration.sourceRect = rect }
  let image = try await SCScreenshotManager.captureImage(
    contentFilter: SCContentFilter(display: display, excludingWindows: hidden), configuration: configuration)
  let bitmap = NSBitmapImageRep(cgImage: image)
  let encoded =
    jpeg
    ? bitmap.representation(using: .jpeg, properties: [.compressionFactor: 0.8])
    : bitmap.representation(using: .png, properties: [:])
  guard let encoded else {
    throw NSError(domain: "t3", code: 2, userInfo: [NSLocalizedDescriptionKey: "encoding-failed"])
  }
  return encoded.base64EncodedString()
}

func run(step: [String: Any]) throws -> [String: Any] {
  let kind = step["kind"] as? String ?? ""
  func done(_ detail: Any? = nil) -> [String: Any] {
    detail.map { ["status": "done", "detail": $0] } ?? ["status": "done"]
  }
  switch kind {
  case "click":
    guard let at = point(step["at"]) else { return ["status": "failed", "detail": "bad-step"] }
    let button: CGMouseButton =
      switch step["button"] as? String {
      case "right": .right
      case "middle": .center
      default: .left
      }
    try click(at: at, button: button, count: step["count"] as? Int ?? 1)
  case "move":
    guard let at = point(step["at"]) else { return ["status": "failed", "detail": "bad-step"] }
    try glide(to: at, caption: step["caption"] as? String, duration: (step["ms"] as? Double).map { $0 / 1000 })
  case "drag":
    guard let from = point(step["from"]), let to = point(step["to"]) else {
      return ["status": "failed", "detail": "bad-step"]
    }
    try drag(from: from, to: to)
  case "scroll":
    try scroll(at: point(step["at"]), dx: Int32(step["dx"] as? Int ?? 0), dy: Int32(step["dy"] as? Int ?? 0))
  case "type":
    try type(step["text"] as? String ?? "")
  case "press":
    press(keyCode: CGKeyCode(step["keyCode"] as? Int ?? 0), flags: UInt64(step["flags"] as? Int ?? 0))
  case "open":
    if let failure = openApp(step["app"] as? String ?? "") { return ["status": "failed", "detail": failure] }
  case "wait":
    try pause(step["seconds"] as? Double ?? 0)
  case "ink":
    let points = (step["points"] as? [Any] ?? []).compactMap(point)
    let id = onMain { overlay.add(step, points: points) }
    return done(id)
  case "hold":
    let button: CGMouseButton? =
      switch step["button"] as? String {
      case "left": .left
      case "right": .right
      case "middle": .center
      default: nil
      }
    hold(button: button, keyCode: (step["keyCode"] as? Int).map { CGKeyCode($0) }, flags: UInt64(step["flags"] as? Int ?? 0))
  case "release":
    releaseHeld()
  case "hotkey":
    guard let shortcut = systemShortcut(Int32(step["id"] as? Int ?? 0)) else {
      return ["status": "failed", "detail": "hotkey-off"]
    }
    press(keyCode: shortcut.key, flags: shortcut.flags)
  case "confirm":
    guard let at = point(step["at"]) else { return ["status": "failed", "detail": "bad-step"] }
    let label = step["label"] as? String ?? "Continue"
    let id = onMain { overlay.add(["shape": "point", "text": label, "name": "confirm"], points: [at]) }
    defer { _ = onMain { overlay.clear(id: id) } }
    try pause(step["seconds"] as? Double ?? 1)
  case "pill":
    let at = point(step["at"])
    onMain { launcher.place(at: at) }
  case "clear":
    let id = step["id"] as? Int
    let name = step["name"] as? String
    if !onMain({ overlay.clear(id: id, name: name) }) { return ["status": "failed", "detail": "no-such-mark"] }
  default:
    return ["status": "failed", "detail": "bad-step"]
  }
  return done()
}

func act(_ steps: [[String: Any]]) -> [String: Any] {
  // A stop ends the batch it lands in; the server refuses the stopped turn's later requests.
  stopSignal.clear()
  let usesPointer = steps.contains {
    ["click", "move", "drag", "scroll", "hold", "release"].contains($0["kind"] as? String ?? "")
  }
  if usesPointer { pointer.take() }
  defer { if usesPointer { pointer.release() } }
  // As Skydive does at the end of a reply: nothing stays held past the batch.
  defer { if !held.isEmpty { releaseHeld() } }
  var results: [[String: Any]] = []
  func stopped() -> [String: Any] { ["results": results, "stopped": stopSignal.current ?? "button"] }
  for step in steps {
    if stopRequested() { return stopped() }
    pointer.renew()
    DispatchQueue.main.async { session.say(status(for: step)) }
    do {
      let started = Date()
      var result = try run(step: step)
      result["ms"] = Int(Date().timeIntervalSince(started) * 1000)
      results.append(result)
      if result["status"] as? String != "done" {
        let failed = step["kind"] as? String == "open" ? "Couldn't open \((step["app"] as? String ?? "").prefix(24))" : "Couldn't do that"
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
  return ["results": results]
}

func handle(_ line: String) async {
  guard let data = line.data(using: .utf8),
    let request = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
  else { return reply(["ok": false, "error": "bad-request"]) }
  let id = request["id"] ?? NSNull()
  func answer(_ body: [String: Any]) { reply(body.merging(["id": id, "ok": true]) { a, _ in a }) }
  switch request["op"] as? String {
  case "info":
    answer(info())
  case "capture":
    // The server's 1 fps frames are "quiet": they neither show the pill nor keep it up.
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
      let data = try await capture(
        display: CGDirectDisplayID(request["display"] as? Int ?? 0),
        width: request["width"] as? Int ?? 0, height: request["height"] as? Int ?? 0,
        jpeg: request["jpeg"] as? Bool ?? false, rect: rect)
      answer(["data": data])
    } catch {
      reply(["id": id, "ok": false, "error": error.localizedDescription])
    }
  case "act":
    let steps = request["steps"] as? [[String: Any]] ?? []
    onMain { session.begin(steps.first.map { status(for: $0) } ?? "Working") }
    defer { DispatchQueue.main.async { session.end() } }
    answer(act(steps))
  case "launcher":
    onMain { launcher.summon() }
    answer([:])
  case "status":
    let working = request["working"] as? Bool ?? false
    let text = request["text"] as? String ?? (working ? "Thinking" : "Done")
    onMain { session.track(working: working, text: text) }
    answer([:])
  case "reply":
    let text = request["text"] as? String ?? ""
    onMain { launcher.agentAnswered(text) }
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
    installUserTap()
    NotificationCenter.default.addObserver(
      forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main
    ) { _ in overlay.rebuild() }
    menuBar.refresh()
    // Requests run one at a time, off the main thread, so the overlay keeps drawing during a batch.
    Thread.detachNewThread {
      while let line = readLine() {
        let finished = DispatchSemaphore(value: 0)
        Task.detached {
          await handle(line)
          finished.signal()
        }
        finished.wait()
      }
      pointer.release()
      DispatchQueue.main.async { exit(0) }
    }
    app.run()
  }
}
