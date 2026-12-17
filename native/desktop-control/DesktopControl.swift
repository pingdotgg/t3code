// t3-desktop-control: the long-running macOS helper behind TruHub's desktop control tools.
// One JSON request per stdin line, one JSON reply per stdout line, echoing the request's "id".
// All points are global display points, top-left origin (the CGDisplayBounds space).
//
//   {"id":1,"op":"info"}                         -> displays, front app, pointer, permissions, ink
//   {"id":2,"op":"capture","display":ID,"width":W,"height":H,"jpeg"?:true,"quiet"?:true,"rect"?:{x,y,width,height}}
//                                                -> {"data":"<base64>"}; rect is in the display's points
//   {"id":3,"op":"act","steps":[...]}             -> {"results":[{"status":"done"|"failed","detail"?,"ms"}],"stopped"?:REASON}
//
// Lines without an "id" are events. {"event":"stop","reason":"escape"|"button"|"shortcut"} means the
// user stopped the agent: Escape twice, the pill's Stop button, or Control-Option-Space. A running
// batch ends at once; the server ends the agent's turn.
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
  let types: [CGEventType] = [.mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .keyDown]
  let mask = types.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << $1.rawValue) }
  userTap = CGEvent.tapCreate(
    tap: .cgSessionEventTap, place: .tailAppendEventTap, options: .listenOnly,
    eventsOfInterest: mask,
    callback: { _, type, event, _ in
      if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        if let userTap { CGEvent.tapEnable(tap: userTap, enable: true) }
      } else if event.getIntegerValueField(.eventSourceUserData) != eventTag {
        if type == .keyDown {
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

/// Control-Option-Space, held only while the agent is at work.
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
      UInt32(kVK_Space), UInt32(controlKey | optionKey), EventHotKeyID(signature: 0x5452_5548, id: 1),
      GetApplicationEventTarget(), 0, &ref)
  }

  func unregister() {
    if let ref { UnregisterEventHotKey(ref) }
    ref = nil
  }
}

/// The agent is at work from its first request until it has been quiet for a while. Main thread only.
final class Session {
  private(set) var active = false
  private var busy = 0
  private var idle: DispatchWorkItem?
  private let hotkey = Hotkey()
  private static let quiet: TimeInterval = 20

  func begin(_ status: String) {
    idle?.cancel()
    busy += 1
    if !active {
      active = true
      hotkey.register()
      menuBar.refresh()
    }
    pill.show(status)
  }

  func say(_ status: String) { if active { pill.set(status) } }

  func end() {
    busy = max(0, busy - 1)
    guard active, busy == 0 else { return }
    let item = DispatchWorkItem { [weak self] in self?.finish("Done") }
    idle = item
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.quiet, execute: item)
  }

  func finish(_ word: String) {
    idle?.cancel()
    active = false
    hotkey.unregister()
    pill.fade(word)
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

  var json: [String: Any] {
    var out: [String: Any] = [
      "id": id, "shape": shape, "points": points.map { ["x": $0.x, "y": $0.y] },
    ]
    if shape == "circle" { out["radius"] = radius }
    if shape == "highlight" { out["width"] = size.width; out["height"] = size.height }
    if let text { out["text"] = text }
    if let color { out["color"] = color }
    if let background { out["background"] = background }
    return out
  }
}

// TruHub indigo, #4655e8.
let inkColor = NSColor(srgbRed: 0x46 / 255, green: 0x55 / 255, blue: 0xE8 / 255, alpha: 1)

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
    for mark in marks { draw(mark) }
  }

  private func local(_ p: CGPoint) -> NSPoint { NSPoint(x: p.x - origin.x, y: p.y - origin.y) }

  private func draw(_ mark: Mark) {
    let ink = color(hex: mark.color) ?? inkColor
    ink.setStroke()
    ink.setFill()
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
      ink.withAlphaComponent(0.18).setFill()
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
      if let text = mark.text {
        let box = color(hex: mark.background) ?? ink
        label(text, at: NSPoint(x: c.x + 18, y: c.y - 14), box: box, words: contrasting(box))
      }
    case "text":
      guard let text = mark.text else { break }
      let box = color(hex: mark.background)
      let words = color(hex: mark.color)
      switch (words, box) {
      case (nil, nil): label(text, at: local(mark.points[0]))
      case (let words?, nil): label(text, at: local(mark.points[0]), box: nil, words: words)
      case (_, let box?): label(text, at: local(mark.points[0]), box: box, words: words ?? contrasting(box))
      }
    default:
      break
    }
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

  func add(
    shape: String, points: [CGPoint], radius: Double, size: CGSize, text: String?, color: String?,
    background: String?
  ) -> Int {
    let mark = Mark(
      id: nextId, shape: shape, points: points, radius: radius, size: size, text: text, color: color,
      background: background)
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
    menuBar.refresh()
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

// MARK: - Pill: what the agent is doing, and Stop

// TruHub's mark (apps/web/public/truly-free-mark.svg).
let markSVG = """
  <svg width="383" height="383" viewBox="0 0 383 383" xmlns="http://www.w3.org/2000/svg"><path fill-rule="evenodd" \
  d="M352.815 66.3309C326.962 102.261 312.935 119.783 276.55 119.783C240.165 119.783 203.684 119.712 167.227 119.712C148.436 96.9709 114.756 93.7633 92.0156 112.554L106.45 130.029C70.0889 130.029 56.0615 147.575 30.209 183.481C70.4719 183.481 110.711 183.505 150.998 183.505L193.87 234.707C213.403 258.764 212.134 294.91 200.931 316.741C239.902 287.083 265.251 236.91 228.459 192.984L220.632 183.649L242.726 183.553C279.111 183.553 293.138 166.031 318.991 130.1C271.284 130.1 223.576 130.076 175.845 130.053L167.203 119.735C167.203 90.2205 191.117 66.307 220.632 66.307C220.632 66.2591 341.756 66.3309 352.815 66.3309Z" \
  fill="#4D8EFF"/></svg>
  """

final class PillView: NSView {
  static let height: CGFloat = 30
  private static let font = NSFont.systemFont(ofSize: 12.5, weight: .medium)
  private let mark = NSImage(data: Data(markSVG.utf8))
  var status = ""

  override var isFlipped: Bool { true }
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

  var preferredWidth: CGFloat {
    let text = (status as NSString).size(withAttributes: [.font: Self.font]).width
    return ceil(10 + 16 + 8 + text + 10 + 22 + 4)
  }

  private var stopRect: NSRect { NSRect(x: bounds.width - 26, y: 4, width: 22, height: 22) }

  override func draw(_ dirtyRect: NSRect) {
    let shape = NSBezierPath(roundedRect: bounds.insetBy(dx: 0.5, dy: 0.5), xRadius: 14.5, yRadius: 14.5)
    NSColor(srgbRed: 0.08, green: 0.08, blue: 0.1, alpha: 0.92).setFill()
    shape.fill()
    NSColor(white: 1, alpha: 0.12).setStroke()
    shape.lineWidth = 1
    shape.stroke()
    mark?.draw(in: NSRect(x: 10, y: 7, width: 16, height: 16))
    let attributes: [NSAttributedString.Key: Any] = [
      .font: Self.font, .foregroundColor: NSColor(white: 1, alpha: 0.92),
    ]
    let size = (status as NSString).size(withAttributes: attributes)
    (status as NSString).draw(at: NSPoint(x: 34, y: (bounds.height - size.height) / 2), withAttributes: attributes)
    NSColor(white: 1, alpha: 0.14).setFill()
    NSBezierPath(ovalIn: stopRect).fill()
    NSColor.white.setFill()
    NSBezierPath(roundedRect: stopRect.insetBy(dx: 7, dy: 7), xRadius: 1.5, yRadius: 1.5).fill()
  }

  override func mouseDown(with event: NSEvent) {
    // The agent's own clicks carry the tag; only the user can press Stop.
    if event.cgEvent?.getIntegerValueField(.eventSourceUserData) == eventTag { return }
    if stopRect.insetBy(dx: -4, dy: -4).contains(convert(event.locationInWindow, from: nil)) {
      requestStop("button")
    }
  }
}

final class Pill {
  private let view = PillView()
  private lazy var panel: NSPanel = {
    let panel = overlayPanel(frame: NSRect(x: 0, y: 0, width: 120, height: PillView.height), levelOffset: 3)
    panel.ignoresMouseEvents = false
    panel.contentView = view
    return panel
  }()
  private var generation = 0
  private var top: CGPoint?

  /// Zero when the pill has never been shown; screenshots leave this window out.
  var windowNumber: Int { panel.isVisible ? panel.windowNumber : 0 }

  func show(_ status: String) {
    generation += 1
    top = workingWindowTop()
    panel.alphaValue = 1
    set(status)
    panel.orderFrontRegardless()
  }

  func set(_ status: String) {
    view.status = status
    let width = view.preferredWidth
    let anchor = top ?? workingWindowTop()
    let corner = cocoaPoint(CGPoint(x: anchor.x - width / 2, y: anchor.y + PillView.height))
    panel.setFrame(NSRect(x: corner.x, y: corner.y, width: width, height: PillView.height), display: false)
    view.frame = NSRect(x: 0, y: 0, width: width, height: PillView.height)
    view.needsDisplay = true
  }

  /// Shows a last word, then fades out once.
  func fade(_ word: String) {
    guard panel.isVisible else { return }
    set(word)
    generation += 1
    let mine = generation
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [self] in
      guard generation == mine else { return }
      NSAnimationContext.runAnimationGroup({ $0.duration = 0.4; panel.animator().alphaValue = 0 }) { [self] in
        if generation == mine { panel.orderOut(nil) }
      }
    }
  }

  /// The top centre of the front app's window, or of the main display, in global points.
  private func workingWindowTop() -> CGPoint {
    let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier
    let windows =
      CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
      as? [[String: Any]] ?? []
    for window in windows
    where (window[kCGWindowOwnerPID as String] as? pid_t) == pid && (window[kCGWindowLayer as String] as? Int) == 0 {
      if let bounds = window[kCGWindowBounds as String] as? NSDictionary,
        let rect = CGRect(dictionaryRepresentation: bounds), rect.width > 200, rect.height > 100
      {
        return CGPoint(x: rect.midX, y: max(rect.minY, safeTop(at: CGPoint(x: rect.midX, y: rect.midY))) + 12)
      }
    }
    let main = CGDisplayBounds(CGMainDisplayID())
    return CGPoint(x: main.midX, y: safeTop(at: CGPoint(x: main.midX, y: main.midY)) + 12)
  }

  /// The highest y on that point's screen clear of the menu bar and the camera notch.
  private func safeTop(at p: CGPoint) -> CGFloat {
    let mainHeight = CGDisplayBounds(CGMainDisplayID()).height
    let cocoa = NSPoint(x: p.x, y: mainHeight - p.y)
    guard let screen = NSScreen.screens.first(where: { NSMouseInRect(cocoa, $0.frame, false) }) ?? NSScreen.main
    else { return p.y }
    let inset = max(screen.safeAreaInsets.top, screen.frame.maxY - screen.visibleFrame.maxY)
    return mainHeight - screen.frame.maxY + inset
  }
}

let pill = Pill()

// MARK: - Menu bar: the marks on screen, clearing them, and Stop

final class MenuBar: NSObject, NSMenuDelegate {
  private var item: NSStatusItem?
  private lazy var icon: NSImage? = {
    let image = NSImage(data: Data(markSVG.utf8))
    image?.size = NSSize(width: 15, height: 15)
    image?.isTemplate = true
    return image
  }()

  /// Shown while there are marks or the agent is at work. Main thread only.
  func refresh() {
    let count = overlay.marks.count
    guard count > 0 || session.active else {
      if let item { NSStatusBar.system.removeStatusItem(item) }
      item = nil
      return
    }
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
    item.button?.toolTip = "TruHub desktop control"
  }

  func menuNeedsUpdate(_ menu: NSMenu) {
    menu.removeAllItems()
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
    let stop = NSMenuItem(title: "Stop agent  ⌃⌥Space", action: session.active ? #selector(stopAgent) : nil, keyEquivalent: "")
    stop.target = self
    stop.isEnabled = session.active
    menu.addItem(stop)
  }

  @objc private func clearOne(_ sender: NSMenuItem) { _ = overlay.clear(id: sender.tag) }
  @objc private func clearAll() { _ = overlay.clear(id: nil) }
  @objc private func stopAgent() { requestStop("button") }
}

let menuBar = MenuBar()

/// Two to four words for the pill.
func status(for step: [String: Any]) -> String {
  switch step["kind"] as? String ?? "" {
  case "click": "Clicking"
  case "move": "Moving"
  case "drag": "Dragging"
  case "scroll": "Scrolling"
  case "type": "Typing"
  case "press": "Pressing keys"
  case "open": "Opening \((step["app"] as? String ?? "").prefix(24))"
  case "wait": "Waiting"
  case "ink": "Drawing"
  case "clear": "Clearing ink"
  default: "Working"
  }
}

// MARK: - Input

func post(_ event: CGEvent?) {
  guard let event else { return }
  event.setIntegerValueField(.eventSourceUserData, value: eventTag)
  event.post(tap: .cghidEventTap)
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
    if stopRequested() { throw Stopped() }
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
    if stopRequested() { throw Stopped() }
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

func capture(display id: CGDirectDisplayID, width: Int, height: Int, jpeg: Bool, rect: CGRect?) async throws
  -> String
{
  let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
  guard let display = content.displays.first(where: { $0.displayID == id }) else {
    throw NSError(domain: "t3", code: 1, userInfo: [NSLocalizedDescriptionKey: "no-such-display"])
  }
  let pillWindow = onMain { pill.windowNumber }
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
        text: step["text"] as? String, color: step["color"] as? String,
        background: step["background"] as? String)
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
  // A stop ends the batch it lands in; the server refuses the stopped turn's later requests.
  stopSignal.clear()
  let usesPointer = steps.contains { ["click", "move", "drag", "scroll"].contains($0["kind"] as? String ?? "") }
  if usesPointer { pointer.take() }
  defer { if usesPointer { pointer.release() } }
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
