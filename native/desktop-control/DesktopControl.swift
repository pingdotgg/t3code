// t3-desktop-control: the long-running macOS helper behind TruHub's desktop control tools.
// One JSON request per stdin line, one JSON reply per stdout line, echoing the request's "id".
// All points are global display points, top-left origin (the CGDisplayBounds space).
//
//   {"id":1,"op":"info"}                         -> displays, front app, pointer, permissions, ink
//   {"id":2,"op":"capture","display":ID,"width":W,"height":H}  -> {"png":"<base64>"}
//   {"id":3,"op":"act","steps":[...]}             -> {"results":[{"status":"done"|"failed","detail"?}],"stopped"?:"escape"}
//
// While a batch runs the helper borrows the real pointer, as OpenAI Skydive does: it hides the
// cursor, moves the hidden pointer to each target, posts ordinary HID events, and at the end of the
// batch puts the pointer back where the user's own movements left it. A drawn agent cursor and the
// ink live in click-through overlay panels, which screenshots include on purpose.

import AppKit
import ApplicationServices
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
// hand-back lands where the user put it. Our own events carry the tag and are ignored.
func installUserMotionTap() {
  let types: [CGEventType] = [.mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged]
  let mask = types.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
  guard
    let tap = CGEvent.tapCreate(
      tap: .cgSessionEventTap, place: .tailAppendEventTap, options: .listenOnly,
      eventsOfInterest: mask,
      callback: { _, _, event, _ in
        if event.getIntegerValueField(.eventSourceUserData) != eventTag {
          pointer.addUserDelta(
            dx: event.getDoubleValueField(.mouseEventDeltaX),
            dy: event.getDoubleValueField(.mouseEventDeltaY))
        }
        return Unmanaged.passUnretained(event)
      }, userInfo: nil)
  else { return }
  let source = CFMachPortCreateRunLoopSource(nil, tap, 0)
  CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
  CGEvent.tapEnable(tap: tap, enable: true)
}

// MARK: - Overlay: agent cursor and ink

struct Mark {
  let id: Int
  let shape: String
  let points: [CGPoint]
  let radius: Double
  let size: CGSize
  let text: String?

  var json: [String: Any] {
    var out: [String: Any] = [
      "id": id, "shape": shape, "points": points.map { ["x": $0.x, "y": $0.y] },
    ]
    if shape == "circle" { out["radius"] = radius }
    if shape == "highlight" { out["width"] = size.width; out["height"] = size.height }
    if let text { out["text"] = text }
    return out
  }
}

let inkColor = NSColor(srgbRed: 1, green: 0.27, blue: 0.42, alpha: 1)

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
    for mark in marks { draw(mark) }
  }

  private func local(_ p: CGPoint) -> NSPoint { NSPoint(x: p.x - origin.x, y: p.y - origin.y) }

  private func draw(_ mark: Mark) {
    inkColor.setStroke()
    inkColor.setFill()
    switch mark.shape {
    case "circle":
      let c = local(mark.points[0])
      let path = NSBezierPath(
        ovalIn: NSRect(x: c.x - mark.radius, y: c.y - mark.radius, width: mark.radius * 2, height: mark.radius * 2))
      path.lineWidth = 4
      path.stroke()
    case "arrow":
      let a = local(mark.points[0])
      let b = local(mark.points[1])
      let path = NSBezierPath()
      path.move(to: a)
      path.line(to: b)
      let angle = atan2(b.y - a.y, b.x - a.x)
      for side in [2.6, -2.6] {
        path.move(to: b)
        path.line(to: NSPoint(x: b.x + 18 * cos(angle + side), y: b.y + 18 * sin(angle + side)))
      }
      path.lineWidth = 4
      path.lineCapStyle = .round
      path.stroke()
    case "highlight":
      let o = local(mark.points[0])
      let rect = NSRect(origin: o, size: mark.size)
      inkColor.withAlphaComponent(0.18).setFill()
      NSBezierPath(roundedRect: rect, xRadius: 6, yRadius: 6).fill()
      let border = NSBezierPath(roundedRect: rect, xRadius: 6, yRadius: 6)
      border.lineWidth = 3
      border.stroke()
    case "point":
      let c = local(mark.points[0])
      NSBezierPath(ovalIn: NSRect(x: c.x - 6, y: c.y - 6, width: 12, height: 12)).fill()
      let ring = NSBezierPath(ovalIn: NSRect(x: c.x - 14, y: c.y - 14, width: 28, height: 28))
      ring.lineWidth = 3
      ring.stroke()
      if let text = mark.text { label(text, at: NSPoint(x: c.x + 18, y: c.y - 14)) }
    case "text":
      if let text = mark.text { label(text, at: local(mark.points[0])) }
    default:
      break
    }
  }
}

func label(_ text: String, at topLeft: NSPoint) {
  let attributes: [NSAttributedString.Key: Any] = [
    .font: NSFont.boldSystemFont(ofSize: 15), .foregroundColor: NSColor.white,
  ]
  let size = (text as NSString).size(withAttributes: attributes)
  let box = NSRect(x: topLeft.x, y: topLeft.y, width: size.width + 16, height: size.height + 8)
  inkColor.setFill()
  NSBezierPath(roundedRect: box, xRadius: 6, yRadius: 6).fill()
  (text as NSString).draw(at: NSPoint(x: box.minX + 8, y: box.minY + 4), withAttributes: attributes)
}

final class CursorView: NSView {
  var caption: String?
  override var isFlipped: Bool { true }

  override func draw(_ dirtyRect: NSRect) {
    let arrow = NSBezierPath()
    let outline: [NSPoint] = [
      NSPoint(x: 2, y: 2), NSPoint(x: 2, y: 24), NSPoint(x: 8, y: 19), NSPoint(x: 12, y: 28),
      NSPoint(x: 16, y: 26), NSPoint(x: 12, y: 17), NSPoint(x: 19, y: 17),
    ]
    arrow.move(to: outline[0])
    outline.dropFirst().forEach { arrow.line(to: $0) }
    arrow.close()
    inkColor.setFill()
    arrow.fill()
    NSColor.white.setStroke()
    arrow.lineWidth = 1.5
    arrow.stroke()
    if let caption { label(caption, at: NSPoint(x: 24, y: 22)) }
  }
}

final class Overlay {
  private var inkPanels: [(display: CGDirectDisplayID, panel: NSPanel, view: InkView)] = []
  private var cursorPanel: NSPanel?
  private let cursorView = CursorView()
  private(set) var marks: [Mark] = []
  private var nextId = 1
  private var cursorTip: CGPoint?
  private static let cursorSize = NSSize(width: 420, height: 64)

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
    if let cursorTip { placeCursor(at: cursorTip) }
  }

  func add(shape: String, points: [CGPoint], radius: Double, size: CGSize, text: String?) -> Int {
    let mark = Mark(id: nextId, shape: shape, points: points, radius: radius, size: size, text: text)
    nextId += 1
    marks.append(mark)
    redrawInk()
    return mark.id
  }

  func clear(id: Int?) -> Bool {
    let before = marks.count
    marks.removeAll { id == nil || $0.id == id }
    redrawInk()
    return id == nil || marks.count < before
  }

  private func redrawInk() {
    if inkPanels.isEmpty && !marks.isEmpty { rebuild(); return }
    for entry in inkPanels {
      entry.view.marks = marks
      entry.view.needsDisplay = true
      if marks.isEmpty { entry.panel.orderOut(nil) } else { entry.panel.orderFrontRegardless() }
    }
  }

  func placeCursor(at tip: CGPoint, caption: String? = nil, keepCaption: Bool = true) {
    cursorTip = tip
    if !keepCaption || caption != nil { cursorView.caption = caption; cursorView.needsDisplay = true }
    let panel = cursorPanel ?? {
      let panel = overlayPanel(frame: NSRect(origin: .zero, size: Self.cursorSize), levelOffset: 2)
      cursorView.frame = NSRect(origin: .zero, size: Self.cursorSize)
      panel.contentView = cursorView
      cursorPanel = panel
      return panel
    }()
    let corner = cocoaPoint(tip)
    panel.setFrameOrigin(NSPoint(x: corner.x - 2, y: corner.y - Self.cursorSize.height + 2))
    panel.orderFrontRegardless()
  }
}

let overlay = Overlay()

// MARK: - Input

func post(_ event: CGEvent?) {
  guard let event else { return }
  event.setIntegerValueField(.eventSourceUserData, value: eventTag)
  event.post(tap: .cghidEventTap)
}

let eventSource = CGEventSource(stateID: .privateState)

struct Stopped: Error {}

func escapeHeld() -> Bool { CGEventSource.keyState(.hidSystemState, key: escapeKeyCode) }

func pause(_ seconds: Double) throws {
  let end = Date().addingTimeInterval(seconds)
  while Date() < end {
    if escapeHeld() { throw Stopped() }
    pointer.renew()
    Thread.sleep(forTimeInterval: min(0.05, max(0, end.timeIntervalSinceNow)))
  }
}

func smoothstep(_ t: Double) -> Double { t * t * (3 - 2 * t) }

// Skydive's "balanced" pace: a 600-point move takes 600/5200 s, shorter moves a little longer per point.
func moveDuration(_ distance: Double) -> Double {
  distance < 1 ? 0 : log1p(distance / 100) * 600 / log(7) / 5200
}

func glide(to target: CGPoint, caption: String?, dragging button: CGMouseButton? = nil) throws {
  let start = pointerLocation()
  let duration = moveDuration(hypot(target.x - start.x, target.y - start.y))
  let type: CGEventType =
    switch button {
    case .left: .leftMouseDragged
    case .right: .rightMouseDragged
    case .some: .otherMouseDragged
    case nil: .mouseMoved
    }
  let begun = Date()
  var done = false
  onMain { overlay.placeCursor(at: start, caption: caption, keepCaption: false) }
  while !done {
    if escapeHeld() { throw Stopped() }
    let elapsed = Date().timeIntervalSince(begun)
    let t = duration == 0 ? 1 : min(1, elapsed / duration)
    done = t >= 1
    let s = smoothstep(t)
    let p = CGPoint(x: start.x + (target.x - start.x) * s, y: start.y + (target.y - start.y) * s)
    if button == nil { pointer.warp(p) }
    post(CGEvent(mouseEventSource: eventSource, mouseType: type, mouseCursorPosition: p, mouseButton: button ?? .left))
    DispatchQueue.main.async { overlay.placeCursor(at: p) }
    pointer.renew()
    if !done { Thread.sleep(forTimeInterval: 0.008) }
  }
}

func click(at p: CGPoint, button: CGMouseButton, count: Int) throws {
  try glide(to: p, caption: nil)
  let (down, up): (CGEventType, CGEventType) =
    button == .right ? (.rightMouseDown, .rightMouseUp) : (.leftMouseDown, .leftMouseUp)
  for state in 1...count {
    for type in [down, up] {
      let event = CGEvent(mouseEventSource: eventSource, mouseType: type, mouseCursorPosition: p, mouseButton: button)
      event?.setIntegerValueField(.mouseEventClickState, value: Int64(state))
      post(event)
      Thread.sleep(forTimeInterval: 0.01)
    }
  }
}

func drag(from a: CGPoint, to b: CGPoint) throws {
  try glide(to: a, caption: nil)
  post(CGEvent(mouseEventSource: eventSource, mouseType: .leftMouseDown, mouseCursorPosition: a, mouseButton: .left))
  Thread.sleep(forTimeInterval: 0.05)
  try glide(to: b, caption: nil, dragging: .left)
  post(CGEvent(mouseEventSource: eventSource, mouseType: .leftMouseUp, mouseCursorPosition: b, mouseButton: .left))
}

func scroll(at p: CGPoint?, dx: Int32, dy: Int32) throws {
  if let p { try glide(to: p, caption: nil) }
  post(CGEvent(scrollWheelEvent2Source: eventSource, units: .line, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0))
}

func type(_ text: String) throws {
  for character in text {
    if escapeHeld() { throw Stopped() }
    let units = Array(String(character).utf16)
    for down in [true, false] {
      let event = CGEvent(keyboardEventSource: eventSource, virtualKey: 0, keyDown: down)
      event?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
      post(event)
    }
    Thread.sleep(forTimeInterval: 0.004)
    pointer.renew()
  }
}

func press(keyCode: CGKeyCode, flags: UInt64) {
  for down in [true, false] {
    let event = CGEvent(keyboardEventSource: eventSource, virtualKey: keyCode, keyDown: down)
    event?.flags = CGEventFlags(rawValue: flags)
    post(event)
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

func capture(display id: CGDirectDisplayID, width: Int, height: Int) async throws -> String {
  let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
  guard let display = content.displays.first(where: { $0.displayID == id }) else {
    throw NSError(domain: "t3", code: 1, userInfo: [NSLocalizedDescriptionKey: "no-such-display"])
  }
  let configuration = SCStreamConfiguration()
  configuration.width = width
  configuration.height = height
  configuration.showsCursor = false
  let image = try await SCScreenshotManager.captureImage(
    contentFilter: SCContentFilter(display: display, excludingWindows: []), configuration: configuration)
  guard let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else {
    throw NSError(domain: "t3", code: 2, userInfo: [NSLocalizedDescriptionKey: "png-encoding-failed"])
  }
  return png.base64EncodedString()
}

func run(step: [String: Any]) throws -> [String: Any] {
  let kind = step["kind"] as? String ?? ""
  func done(_ detail: Any? = nil) -> [String: Any] {
    detail.map { ["status": "done", "detail": $0] } ?? ["status": "done"]
  }
  switch kind {
  case "click":
    guard let at = point(step["at"]) else { return ["status": "failed", "detail": "bad-step"] }
    try click(
      at: at, button: step["button"] as? String == "right" ? .right : .left, count: step["count"] as? Int ?? 1)
  case "move":
    guard let at = point(step["at"]) else { return ["status": "failed", "detail": "bad-step"] }
    try glide(to: at, caption: step["caption"] as? String)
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
    let id = onMain {
      overlay.add(
        shape: step["shape"] as? String ?? "", points: points, radius: step["radius"] as? Double ?? 0,
        size: CGSize(width: step["width"] as? Double ?? 0, height: step["height"] as? Double ?? 0),
        text: step["text"] as? String)
    }
    return done(id)
  case "clear":
    let id = step["id"] as? Int
    if !onMain({ overlay.clear(id: id) }) { return ["status": "failed", "detail": "no-such-mark"] }
  default:
    return ["status": "failed", "detail": "bad-step"]
  }
  return done()
}

func act(_ steps: [[String: Any]]) -> [String: Any] {
  let usesPointer = steps.contains { ["click", "move", "drag", "scroll"].contains($0["kind"] as? String ?? "") }
  if usesPointer { pointer.take() }
  defer { if usesPointer { pointer.release() } }
  var results: [[String: Any]] = []
  for step in steps {
    if escapeHeld() { return ["results": results, "stopped": "escape"] }
    pointer.renew()
    do {
      let result = try run(step: step)
      results.append(result)
      if result["status"] as? String != "done" { break }
    } catch is Stopped {
      return ["results": results, "stopped": "escape"]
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
    do {
      let png = try await capture(
        display: CGDirectDisplayID(request["display"] as? Int ?? 0),
        width: request["width"] as? Int ?? 0, height: request["height"] as? Int ?? 0)
      answer(["png": png])
    } catch {
      reply(["id": id, "ok": false, "error": error.localizedDescription])
    }
  case "act":
    answer(act(request["steps"] as? [[String: Any]] ?? []))
  default:
    reply(["id": id, "ok": false, "error": "unknown-op"])
  }
}

// MARK: - Main

@main
struct DesktopControlHelper {
  static func main() {
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)
    installUserMotionTap()
    NotificationCenter.default.addObserver(
      forName: NSApplication.didChangeScreenParametersNotification, object: nil, queue: .main
    ) { _ in overlay.rebuild() }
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
