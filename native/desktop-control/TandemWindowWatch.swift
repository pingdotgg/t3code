// Where other apps' windows and controls are, for the cards that follow them.
//
// WindowServer tells this process when a watched window moves. Accessibility's own window-moved
// notice comes late or not at all during a drag, and reading a position on a timer costs the same
// while it moves and something while it doesn't. The call is private, so without it a card falls
// back to the reads that already follow scrolling.

import AppKit
import ApplicationServices

func listedWindows() -> [ListedWindow] {
  let all = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
  return (all as? [[String: Any]] ?? []).compactMap(listedWindow)
}

private func listedWindow(_ info: [String: Any]) -> ListedWindow? {
  guard let id = info[kCGWindowNumber as String] as? CGWindowID,
    let pid = info[kCGWindowOwnerPID as String] as? pid_t,
    let box = info[kCGWindowBounds as String] as? NSDictionary,
    let bounds = CGRect(dictionaryRepresentation: box)
  else { return nil }
  return ListedWindow(
    id: id, pid: pid, layer: info[kCGWindowLayer as String] as? Int ?? 0, bounds: bounds,
    alpha: info[kCGWindowAlpha as String] as? Double ?? 1)
}

/// One window, on screen or not; nil once it no longer exists.
func describedWindow(_ id: CGWindowID) -> ListedWindow? {
  var ids = [UnsafeRawPointer(bitPattern: UInt(id))]
  guard let array = CFArrayCreate(nil, &ids, 1, nil),
    let found = CGWindowListCreateDescriptionFromArray(array) as? [[String: Any]]
  else { return nil }
  return found.first.flatMap(listedWindow)
}

/// The frontmost ordinary window at a point, leaving out Tandem's own.
func windowUnder(_ point: CGPoint) -> CGWindowID? {
  listedWindows().first {
    $0.pid != getpid() && (0..<20).contains($0.layer) && $0.alpha > 0.1 && $0.bounds.contains(point)
  }?.id
}

private let skyLight = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_NOW)

private func skyLightCall<T>(_ name: String, as type: T.Type) -> T? {
  dlsym(skyLight, name).map { unsafeBitCast($0, to: type) }
}

/// Whether a window that is off the screen is only on another Space.
private func isOnAnotherSpace(_ id: CGWindowID) -> Bool {
  typealias CopySpaces = @convention(c) (Int32, Int32, CFArray) -> Unmanaged<CFArray>?
  guard let connection = PrivateAPI.shared.mainConnectionID?(),
    let copy = skyLightCall("SLSCopySpacesForWindows", as: CopySpaces.self)
  else { return false }
  func count(_ mask: Int32) -> Int {
    (copy(connection, mask, [NSNumber(value: id)] as CFArray)?.takeRetainedValue() as? [Any])?.count ?? 0
  }
  // 5: Spaces showing now. 6: the others.
  return count(5) == 0 && count(6) > 0
}

/// Whether a window that left the screen can come back: minimized, hidden with its app or on
/// another Space. An app may keep a closed window around, so existing is not enough.
func canReturn(_ id: CGWindowID, of pid: pid_t) -> Bool {
  guard describedWindow(id) != nil, let app = NSRunningApplication(processIdentifier: pid) else { return false }
  if app.isHidden || isOnAnotherSpace(id) { return true }
  let windows = axValue(application(pid), kAXWindowsAttribute) as? [AXUIElement] ?? []
  return windows.contains { windowId($0) == id && axValue($0, kAXMinimizedAttribute) as? Bool == true }
}

/// Whether an app crashed, from the report macOS writes about half a second later: the exit status
/// NSWorkspace gives is 0 for a crash too.
func hasCrashReport(of executable: String, pid: pid_t) -> Bool {
  let folder = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Logs/DiagnosticReports")
  let files = try? FileManager.default.contentsOfDirectory(
    at: folder, includingPropertiesForKeys: [.contentModificationDateKey])
  return (files ?? []).contains { file in
    guard file.lastPathComponent.hasPrefix(executable + "-"), file.pathExtension == "ips",
      let written = try? file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate,
      written.timeIntervalSinceNow > -30, let report = try? String(contentsOf: file, encoding: .utf8)
    else { return false }
    return report.range(of: "\"pid\"\\s*:\\s*\(pid)\\b", options: .regularExpression) != nil
  }
}

/// WindowServer's notices about the windows cards sit beside. Main thread only.
final class WindowNotices {
  private typealias Handler = @convention(c) (UInt32, UnsafeMutableRawPointer?, Int, UnsafeMutableRawPointer?) -> Void
  private typealias Register = @convention(c) (Handler, UInt32, UnsafeMutableRawPointer?) -> Int32
  private typealias Request = @convention(c) (Int32, UnsafePointer<CGWindowID>, Int32) -> Int32

  private static let moved: UInt32 = 806
  private static let resized: UInt32 = 807
  /// Closed, reordered, shown and hidden.
  private static let others: [UInt32] = [804, 808, 815, 816]

  private var registered = false
  private var watched: Set<CGWindowID> = []

  func watch(_ ids: Set<CGWindowID>) {
    guard ids != watched, let connection = PrivateAPI.shared.mainConnectionID?(),
      let request = skyLightCall("SLSRequestNotificationsForWindows", as: Request.self)
    else { return }
    if !registered {
      guard let register = skyLightCall("SLSRegisterNotifyProc", as: Register.self) else { return }
      registered = true
      let handler: Handler = { event, data, length, _ in
        guard let data, length >= MemoryLayout<CGWindowID>.size else { return }
        let id = data.loadUnaligned(as: CGWindowID.self)
        if Thread.isMainThread {
          tandemCards.windowChanged(id, moved: event == WindowNotices.moved)
        } else {
          DispatchQueue.main.async { tandemCards.windowChanged(id, moved: event == WindowNotices.moved) }
        }
      }
      for event in [Self.moved, Self.resized] + Self.others { _ = register(handler, event, nil) }
    }
    watched = ids
    var list = Array(ids)
    list.append(0)  // Never an empty buffer; the count leaves it out.
    _ = request(connection, list, Int32(ids.count))
  }
}

// MARK: - Controls

func isAlive(_ element: AXUIElement) -> Bool { axValue(element, kAXRoleAttribute) != nil }

/// The parts of a window an element scrolls inside, each holding something bigger than itself, and
/// whether it is in a web page.
func scrollViews(around element: AXUIElement) -> (views: [AXUIElement], web: Bool) {
  var found: [AXUIElement] = []
  var web = false
  var inner = axFrame(element) ?? .zero
  var next = axElement(element, kAXParentAttribute)
  while let view = next {
    let role = axRole(view)
    if role == "WebArea" { web = true }
    if role == "Window" || role == "Application" { break }
    if let frame = axFrame(view), frame.width > 1, frame.height > 1 {
      let overflows = inner.width > frame.width + 1 || inner.height > frame.height + 1
      if role == "ScrollArea" || overflows { found.append(view) }
      inner = frame
    }
    next = axElement(view, kAXParentAttribute)
  }
  return (found, web)
}

/// The control at a spot found by sight, so the card can follow it as the page scrolls. Nothing when
/// the app only offers something much bigger, such as a canvas.
func elementAt(_ rect: CGRect, in pid: pid_t) -> AXUIElement? {
  var found: AXUIElement?
  let app = application(pid, contents: true)
  AXUIElementCopyElementAtPosition(app, Float(rect.midX), Float(rect.midY), &found)
  guard let found, let frame = axFrame(found),
    frame.width * frame.height < max(rect.width * rect.height * 6, 40_000)
  else { return nil }
  return found
}

private let fieldRoles: Set<String> = ["TextField", "TextArea", "ComboBox", "SearchField"]

/// Slow when the app in front is busy, so never on the main thread.
func readWorkSpot() -> (spot: WorkSpot, display: Display) {
  let display = activeDisplay()
  var spot = WorkSpot(cursor: pointer.userLocation)
  if let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier, pid != getpid() {
    let app = application(pid, contents: true)
    AXUIElementSetMessagingTimeout(app, 0.25)
    if let focused = axElement(app, kAXFocusedUIElementAttribute), fieldRoles.contains(axRole(focused)) {
      spot.field = axFrame(focused)
      spot.caret = caret(in: focused)
    }
    var under: AXUIElement?
    AXUIElementCopyElementAtPosition(app, Float(spot.cursor.x), Float(spot.cursor.y), &under)
    if let frame = under.flatMap(axFrame), frame.contains(spot.cursor),
      frame.width * frame.height < display.bounds.width * display.bounds.height / 8
    {
      spot.hovered = frame
    }
  }
  if !display.bounds.contains(spot.cursor) {
    // The pointer waits on another display than the one in use.
    spot.hovered = nil
    let typing = spot.caret ?? spot.field
    spot.cursor =
      typing.map { CGPoint(x: $0.midX, y: $0.midY) }
      ?? CGPoint(x: display.bounds.midX, y: display.bounds.minY + 64)
  }
  return (spot, display)
}

private func caret(in field: AXUIElement) -> CGRect? {
  guard let value = axValue(field, kAXSelectedTextRangeAttribute), CFGetTypeID(value) == AXValueGetTypeID()
  else { return nil }
  var range = CFRange()
  guard AXValueGetValue(value as! AXValue, .cfRange, &range) else { return nil }
  func bounds(_ range: CFRange) -> CGRect? {
    var range = range
    var result: CFTypeRef?
    guard let asked = AXValueCreate(.cfRange, &range),
      AXUIElementCopyParameterizedAttributeValue(
        field, kAXBoundsForRangeParameterizedAttribute as CFString, asked, &result) == .success,
      let result, CFGetTypeID(result) == AXValueGetTypeID()
    else { return nil }
    var rect = CGRect.zero
    return AXValueGetValue(result as! AXValue, .cgRect, &rect) && rect.height > 0 ? rect : nil
  }
  if let here = bounds(range) { return here }
  // Many fields have no box for an empty selection; the letter before it has one.
  guard range.location > 0, let before = bounds(CFRange(location: range.location - 1, length: 1)) else { return nil }
  return CGRect(x: before.maxX, y: before.minY, width: 1, height: before.height)
}
