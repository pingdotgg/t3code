// Newline-delimited JSON over stdio: one request per stdin line, one response per stdout line.
// Requests run strictly in arrival order; the process exits 0 when stdin closes.

import AppKit

typealias JSONObject = [String: Any]

enum Reason: String {
  case accessibilityDenied = "accessibility_denied"
  case screenRecordingDenied = "screen_recording_denied"
  case appNotFound = "app_not_found"
  case appNotRunning = "app_not_running"
  case noWindow = "no_window"
  case staleRef = "stale_ref"
  case noScreenshot = "no_screenshot"
  case invalidRequest = "invalid_request"
  case failed = "failed"
}

struct Failure: Error {
  let reason: Reason
  let detail: String?

  init(_ reason: Reason, _ detail: String? = nil) {
    self.reason = reason
    self.detail = detail
  }
}

func nullable(_ value: Any?) -> Any { value ?? NSNull() }

struct Params {
  let values: JSONObject

  private func raw(_ key: String) -> Any? {
    guard let value = values[key], !(value is NSNull) else { return nil }
    return value
  }

  func string(_ key: String) throws -> String? {
    guard let value = raw(key) else { return nil }
    guard let string = value as? String else { throw Failure(.invalidRequest, "\(key) must be a string.") }
    return string
  }

  func requiredString(_ key: String) throws -> String {
    guard let string = try string(key), !string.isEmpty else {
      throw Failure(.invalidRequest, "\(key) is required.")
    }
    return string
  }

  func number(_ key: String) throws -> Double? {
    guard let value = raw(key) else { return nil }
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
      number.doubleValue.isFinite
    else { throw Failure(.invalidRequest, "\(key) must be a number.") }
    return number.doubleValue
  }

  func bool(_ key: String) throws -> Bool? {
    guard let value = raw(key) else { return nil }
    guard let number = value as? NSNumber, CFGetTypeID(number) == CFBooleanGetTypeID() else {
      throw Failure(.invalidRequest, "\(key) must be a boolean.")
    }
    return number.boolValue
  }

  func strings(_ key: String) throws -> [String]? {
    guard let value = raw(key) else { return nil }
    guard let strings = value as? [String] else {
      throw Failure(.invalidRequest, "\(key) must be an array of strings.")
    }
    return strings
  }

  func pid() throws -> pid_t {
    guard let number = try number("pid"), let pid = pid_t(exactly: number), pid > 0 else {
      throw Failure(.invalidRequest, "pid must be a positive integer.")
    }
    return pid
  }
}

@main
enum ComputerUse {
  static func main() {
    signal(SIGPIPE, SIG_IGN)
    // The server stops the helper with SIGTERM; a paste in flight puts the clipboard back first.
    signal(SIGTERM, SIG_IGN)
    let terminate = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
    terminate.setEventHandler {
      MainActor.assumeIsolated { Paste.restorePending() }
      exit(0)
    }
    terminate.resume()
    // ScreenCaptureKit asserts without a WindowServer connection; NSApplication opens one.
    // Prohibited keeps the helper out of the Dock and unable to activate.
    NSApplication.shared.setActivationPolicy(.prohibited)
    let (lines, input) = AsyncStream.makeStream(of: String.self)
    Thread {
      while let line = readLine(strippingNewline: true) { input.yield(line) }
      input.finish()
    }.start()
    Task { @MainActor in
      let server = Server()
      for await line in lines where !line.allSatisfy(\.isWhitespace) {
        send(await server.respond(to: line))
      }
      exit(0)
    }
    // NSWorkspace only refreshes runningApplications while the main run loop runs.
    RunLoop.main.run()
  }

  private static func send(_ response: JSONObject) {
    let options: JSONSerialization.WritingOptions = [.withoutEscapingSlashes]
    var data: Data
    if JSONSerialization.isValidJSONObject(response),
      let encoded = try? JSONSerialization.data(withJSONObject: response, options: options)
    {
      data = encoded
    } else {
      let fallback: JSONObject = [
        "id": response["id"] as? String ?? "", "ok": false, "reason": Reason.failed.rawValue,
        "detail": "The response could not be encoded.",
      ]
      data = (try? JSONSerialization.data(withJSONObject: fallback, options: options)) ?? Data()
    }
    data.append(0x0A)
    data.withUnsafeBytes { buffer in
      guard let base = buffer.baseAddress else { return }
      var offset = 0
      while offset < buffer.count {
        let written = write(STDOUT_FILENO, base + offset, buffer.count - offset)
        if written < 0 {
          if errno == EINTR { continue }
          exit(0)
        }
        offset += written
      }
    }
  }
}

struct Shot {
  let frame: CGRect
  let width: Int
  let height: Int
}

struct Session {
  var refs: [String: AXUIElement] = [:]
  var known: [ElementKey: String] = [:]
  var nextRef = 1
  var window: AXUIElement?
  var shot: Shot?
}

/// When the app last reported a change to its accessibility tree.
private final class Activity {
  var last = Date()
}

@MainActor
final class Server {
  private var sessions: [pid_t: Session] = [:]
  private static let maxActions = 20
  private static let settleQuiet: TimeInterval = 0.2
  private static let settleCap: TimeInterval = 2
  private static let settleNotifications = [
    kAXCreatedNotification, kAXUIElementDestroyedNotification, kAXValueChangedNotification,
    kAXTitleChangedNotification, kAXFocusedUIElementChangedNotification, kAXFocusedWindowChangedNotification,
    kAXWindowCreatedNotification, kAXLayoutChangedNotification, kAXSelectedChildrenChangedNotification,
    kAXSelectedTextChangedNotification, kAXRowCountChangedNotification, kAXMenuOpenedNotification,
    kAXMenuClosedNotification,
  ]

  func respond(to line: String) async -> JSONObject {
    var id = ""
    do {
      guard let request = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? JSONObject else {
        throw Failure(.invalidRequest, "Malformed JSON.")
      }
      guard let requestId = request["id"] as? String else { throw Failure(.invalidRequest, "id must be a string.") }
      id = requestId
      guard let op = request["op"] as? String else { throw Failure(.invalidRequest, "op must be a string.") }
      let params = Params(values: request)
      let result: JSONObject
      switch op {
      case "status": result = status()
      case "resolve": result = try Apps.resolve(params.requiredString("app")).info.json
      case "snapshot": result = try await snapshot(params)
      case "act": result = try await act(params)
      case "open":
        result = try await Apps.open(
          params.requiredString("app"), hidden: params.bool("hidden") ?? false,
          waitForWindow: params.bool("waitForWindow") ?? false)
      default: throw Failure(.invalidRequest, "Unknown op \(op).")
      }
      return ["id": id, "ok": true, "result": result]
    } catch let failure as Failure {
      var response: JSONObject = ["id": id, "ok": false, "reason": failure.reason.rawValue]
      if let detail = failure.detail { response["detail"] = detail }
      return response
    } catch {
      return ["id": id, "ok": false, "reason": Reason.failed.rawValue, "detail": error.localizedDescription]
    }
  }

  private func status() -> JSONObject {
    let apps = NSWorkspace.shared.runningApplications
      .filter { $0.activationPolicy == .regular }
      .map(AppInfo.init)
      .sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
    let pointer = CGEvent(source: nil)?.location ?? .zero
    return [
      "accessibility": AXIsProcessTrusted(),
      "screenRecording": CGPreflightScreenCaptureAccess(),
      "frontmost": nullable(NSWorkspace.shared.frontmostApplication.map { AppInfo($0).json }),
      "apps": apps.map(\.json),
      "pointer": ["x": pointer.x, "y": pointer.y],
    ]
  }

  private func runningApp(_ pid: pid_t) throws {
    guard let app = NSRunningApplication(processIdentifier: pid), !app.isTerminated else {
      throw Failure(.appNotRunning, "No app is running with pid \(pid).")
    }
  }

  private func snapshot(_ params: Params) async throws -> JSONObject {
    let pid = try params.pid()
    let query = try params.string("window")
    let readTree = try params.bool("tree") ?? true
    let includeImage = try params.bool("includeImage") ?? false
    guard AXIsProcessTrusted() else { throw Failure(.accessibilityDenied) }
    try runningApp(pid)
    sessions = sessions.filter { NSRunningApplication(processIdentifier: $0.key) != nil }

    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 1.0)
    let windows = try AX.windows(of: app)
    let titles = windows.map { AX.string($0, kAXTitleAttribute) ?? "" }
    let window: AXUIElement
    if let query, !query.isEmpty {
      guard let index = titles.firstIndex(where: { $0.range(of: query, options: .caseInsensitive) != nil }) else {
        let available = titles.map(AX.quote).joined(separator: ", ")
        throw Failure(.noWindow, "No window title contains \(AX.quote(query)); windows: [\(available)].")
      }
      window = windows[index]
    } else if let found = AX.element(app, kAXFocusedWindowAttribute) ?? AX.element(app, kAXMainWindowAttribute)
      ?? windows.first
    {
      window = found
    } else {
      throw Failure(.noWindow, "The app has no windows.")
    }

    let frame = AX.frame(window) ?? .zero
    var windowInfo: JSONObject = [
      "title": AX.string(window, kAXTitleAttribute) ?? "", "x": frame.minX, "y": frame.minY,
      "width": frame.width, "height": frame.height,
    ]
    var result: JSONObject = ["windows": titles]
    sessions[pid, default: Session()].window = window
    if readTree {
      let session = sessions[pid, default: Session()]
      var tree = Tree(known: session.known, nextRef: session.nextRef)
      tree.walk(window)
      sessions[pid, default: Session()].refs = tree.refs
      sessions[pid, default: Session()].known = tree.seen
      sessions[pid, default: Session()].nextRef = tree.nextRef
      if let rootRef = tree.rootRef { windowInfo["ref"] = rootRef }
      result["tree"] = tree.text
      result["truncated"] = tree.truncated
    }
    result["window"] = windowInfo
    guard includeImage else { return result }
    guard CGPreflightScreenCaptureAccess() else {
      result["screenshotError"] = Reason.screenRecordingDenied.rawValue
      return result
    }
    do {
      let capture = try await Capture.window(pid: pid, matching: frame)
      sessions[pid, default: Session()].shot = Shot(frame: capture.frame, width: capture.width, height: capture.height)
      result["screenshot"] = [
        "mimeType": "image/png", "data": capture.png.base64EncodedString(), "width": capture.width,
        "height": capture.height,
      ]
    } catch CaptureError.noWindow {
      result["screenshotError"] = Reason.noWindow.rawValue
    } catch CaptureError.failed(let message) {
      result["screenshotError"] = "failed: \(message)"
    } catch {
      result["screenshotError"] = "failed: \(error.localizedDescription)"
    }
    return result
  }

  /// Runs the actions in order, then reads the window again once the app has settled.
  private func act(_ params: Params) async throws -> JSONObject {
    let pid = try params.pid()
    guard AXIsProcessTrusted() else { throw Failure(.accessibilityDenied) }
    try runningApp(pid)
    guard let actions = params.values["actions"] as? [JSONObject], (1...Self.maxActions).contains(actions.count)
    else { throw Failure(.invalidRequest, "actions must hold 1 to \(Self.maxActions) actions.") }
    for (index, values) in actions.enumerated() {
      let kind = values["action"] as? String ?? "?"
      do {
        try await perform(kind, Params(values: values), pid: pid)
      } catch let failure as Failure where actions.count > 1 {
        let label = "Action \(index + 1) of \(actions.count) (\(kind))"
        throw Failure(failure.reason, failure.detail.map { "\(label): \($0)" } ?? label)
      }
    }
    guard try params.bool("snapshot") ?? true else { return [:] }
    await settle(pid)
    return try await snapshot(params)
  }

  private func perform(_ kind: String, _ action: Params, pid: pid_t) async throws {
    switch kind {
    case "click", "double_click", "right_click":
      let button: CGMouseButton
      let buttonName = try kind == "right_click" ? "right" : action.string("button") ?? "left"
      switch buttonName {
      case "left": button = .left
      case "right": button = .right
      case "middle": button = .center
      default: throw Failure(.invalidRequest, "button must be left, right or middle.")
      }
      let clicks = try kind == "double_click" ? 2 : Int(action.number("clickCount") ?? 1)
      guard (1...3).contains(clicks) else { throw Failure(.invalidRequest, "clickCount must be 1 to 3.") }
      let hold = try holdSeconds(action)
      let combo = try action.string("key").map(Input.combo)
      if let ref = try action.string("ref"), clicks == 1, hold == 0, combo == nil {
        let element = try element(ref, pid: pid)
        let offered = try AX.actions(element)
        if button == .left, let press = [kAXPressAction, kAXConfirmAction, kAXPickAction].first(where: offered.contains) {
          return try AX.perform(element, press)
        }
        if button == .right, offered.contains(kAXShowMenuAction) { return try AX.perform(element, kAXShowMenuAction) }
      }
      try await Input.click(
        pid: pid, at: requiredPoint(action, pid: pid), button: button, clicks: clicks, combo: combo, hold: hold)
    case "type":
      let text = try action.requiredString("text")
      guard text.utf16.count <= 20_000 else { throw Failure(.invalidRequest, "text is longer than 20000 characters.") }
      var target: AXUIElement?
      if let ref = try action.string("ref") {
        let element = try element(ref, pid: pid)
        try focus(element, strict: false)
        target = element
      } else {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 1.0)
        target = AX.element(app, kAXFocusedUIElementAttribute)
      }
      // Inserting at the caret through AX needs no keyboard focus; keystrokes are the fallback
      // for apps that ignore it, and carry newlines as Return.
      if text.contains(where: \.isNewline) || !(target.map { AX.insert($0, text) } ?? false) {
        try Input.type(pid: pid, text: text)
      }
    case "set_value":
      let element = try element(action.requiredString("ref"), pid: pid)
      guard let value = try action.string("value") else { throw Failure(.invalidRequest, "value is required.") }
      try AX.setValue(element, value)
    case "press":
      let combo = try Input.combo(action.requiredString("key"))
      guard let code = combo.code else { throw Failure(.invalidRequest, "press needs a key besides modifiers.") }
      if let ref = try action.string("ref") { try focus(element(ref, pid: pid), strict: false) }
      let hold = try holdSeconds(action)
      try Input.key(pid: pid, code: code, flags: combo.flags, down: true)
      if hold > 0 { try await Task.sleep(nanoseconds: UInt64(hold * 1_000_000_000)) }
      try Input.key(pid: pid, code: code, flags: combo.flags, down: false)
    case "scroll":
      let direction = try action.requiredString("direction")
      let amount = try action.number("amount") ?? 1
      guard amount > 0, amount <= 50 else { throw Failure(.invalidRequest, "amount must be above 0 and at most 50 pages.") }
      let point: CGPoint
      let area: CGRect
      if let ref = try action.string("ref") {
        guard let frame = AX.frame(try element(ref, pid: pid)), frame.width > 0, frame.height > 0 else {
          throw Failure(.failed, "The element has no on-screen frame.")
        }
        point = CGPoint(x: frame.midX, y: frame.midY)
        area = frame
      } else {
        area = try windowFrame(pid)
        point = try optionalPoint(action, pid: pid) ?? CGPoint(x: area.midX, y: area.midY)
      }
      let page = 0.9 * amount
      switch direction {
      case "up": try Input.scroll(pid: pid, at: point, pixels: (0, page * area.height))
      case "down": try Input.scroll(pid: pid, at: point, pixels: (0, -page * area.height))
      case "left": try Input.scroll(pid: pid, at: point, pixels: (page * area.width, 0))
      case "right": try Input.scroll(pid: pid, at: point, pixels: (-page * area.width, 0))
      default: throw Failure(.invalidRequest, "direction must be up, down, left or right.")
      }
    case "drag":
      let from = try requiredPoint(action, pid: pid)
      guard let to = try optionalPoint(action, pid: pid, ref: "toRef", x: "toX", y: "toY") else {
        throw Failure(.invalidRequest, "drag needs toRef or toX/toY.")
      }
      try Input.drag(pid: pid, from: from, to: to)
    case "focus":
      try focus(element(action.requiredString("ref"), pid: pid), strict: true)
    case "paste":
      let text = try action.requiredString("text")
      let format = try action.string("format") ?? "text"
      if let ref = try action.string("ref") { try focus(element(ref, pid: pid), strict: false) }
      try await Paste.paste(text, format: format, pid: pid)
    case "secondary":
      let ref = try action.requiredString("ref")
      let element = try element(ref, pid: pid)
      let name = try action.requiredString("name")
      let offered = AX.secondaryActions(element)
      guard let match = offered.first(where: { $0.name.caseInsensitiveCompare(name) == .orderedSame }) else {
        throw Failure(
          .invalidRequest,
          offered.isEmpty
            ? "\(ref) lists no secondary actions."
            : "\(ref) lists only \(offered.map(\.name).joined(separator: ", ")).")
      }
      switch match.perform {
      case .action(let raw): try AX.perform(element, raw)
      case .set(let attribute, let open):
        try AX.check(
          AXUIElementSetAttributeValue(element, attribute as CFString, open ? kCFBooleanTrue : kCFBooleanFalse), name)
      }
    case "select_text":
      try selectText(action, pid: pid)
    default:
      throw Failure(.invalidRequest, "Unknown action \(kind).")
    }
  }

  private func selectText(_ action: Params, pid: pid_t) throws {
    let ref = try action.requiredString("ref")
    let element = try element(ref, pid: pid)
    let text = try action.requiredString("text")
    let prefix = try action.string("prefix") ?? ""
    let suffix = try action.string("suffix") ?? ""
    guard let value = AX.string(element, kAXValueAttribute) else {
      throw Failure(.failed, "\(ref) has no text to select in.")
    }
    let haystack = value as NSString
    let needle = prefix + text + suffix
    var matches: [Int] = []
    var searchFrom = 0
    while searchFrom <= haystack.length {
      let found = haystack.range(of: needle, options: [], range: NSRange(location: searchFrom, length: haystack.length - searchFrom))
      if found.location == NSNotFound { break }
      matches.append(found.location)
      searchFrom = found.location + 1
    }
    guard let first = matches.first else { throw Failure(.failed, "\(AX.quote(needle)) is not in \(ref)'s text.") }
    guard matches.count == 1 else {
      throw Failure(.invalidRequest, "\(AX.quote(needle)) appears \(matches.count) times in \(ref); add prefix or suffix.")
    }
    let start = first + (prefix as NSString).length
    let length = (text as NSString).length
    var range: CFRange
    switch try action.string("cursor") {
    case nil: range = CFRange(location: start, length: length)
    case "before": range = CFRange(location: start, length: 0)
    case "after": range = CFRange(location: start + length, length: 0)
    default: throw Failure(.invalidRequest, "cursor must be before or after.")
    }
    guard let selection = AXValueCreate(.cfRange, &range) else { throw Failure(.failed, "Could not build the selection.") }
    try focus(element, strict: false)
    try AX.check(
      AXUIElementSetAttributeValue(element, kAXSelectedTextRangeAttribute as CFString, selection), "Selecting the text")
  }

  /// Waits until the app stops reporting tree changes for a moment, or the cap passes.
  private func settle(_ pid: pid_t) async {
    let activity = Activity()
    var observer: AXObserver?
    let callback: AXObserverCallback = { _, _, _, context in
      guard let context else { return }
      Unmanaged<Activity>.fromOpaque(context).takeUnretainedValue().last = Date()
    }
    guard AXObserverCreate(pid, callback, &observer) == .success, let observer else {
      try? await Task.sleep(nanoseconds: 250_000_000)
      return
    }
    let app = AXUIElementCreateApplication(pid)
    let context = Unmanaged.passUnretained(activity).toOpaque()
    for notification in Self.settleNotifications {
      AXObserverAddNotification(observer, app, notification as CFString, context)
    }
    let source = AXObserverGetRunLoopSource(observer)
    CFRunLoopAddSource(CFRunLoopGetMain(), source, .defaultMode)
    defer {
      CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .defaultMode)
      for notification in Self.settleNotifications {
        AXObserverRemoveNotification(observer, app, notification as CFString)
      }
    }
    let start = Date()
    activity.last = start
    while Date().timeIntervalSince(start) < Self.settleCap {
      try? await Task.sleep(nanoseconds: 50_000_000)
      if Date().timeIntervalSince(activity.last) >= Self.settleQuiet { break }
    }
    withExtendedLifetime(activity) {}
  }

  private func holdSeconds(_ params: Params) throws -> Double {
    let seconds = try params.number("duration") ?? 0
    guard (0...30).contains(seconds) else { throw Failure(.invalidRequest, "duration must be 0 to 30 seconds.") }
    return seconds
  }

  private func focus(_ element: AXUIElement, strict: Bool) throws {
    let error = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    if strict || error == .invalidUIElement || error == .apiDisabled { try AX.check(error, "Focusing the element") }
  }

  private func element(_ ref: String, pid: pid_t) throws -> AXUIElement {
    guard let element = sessions[pid]?.refs[ref] else {
      throw Failure(.staleRef, "unknown ref \(ref)")
    }
    AXUIElementSetMessagingTimeout(element, 1.0)
    var role: CFTypeRef?
    let error = AXUIElementCopyAttributeValue(element, kAXRoleAttribute as CFString, &role)
    if error == .invalidUIElement || error == .apiDisabled { try AX.check(error, "Reading the element") }
    return element
  }

  private func optionalPoint(
    _ params: Params, pid: pid_t, ref refKey: String = "ref", x xKey: String = "x", y yKey: String = "y"
  ) throws -> CGPoint? {
    if let ref = try params.string(refKey) { return try AX.center(element(ref, pid: pid)) }
    switch (try params.number(xKey), try params.number(yKey)) {
    case (nil, nil): return nil
    case (let x?, let y?):
      guard let shot = sessions[pid]?.shot else {
        throw Failure(.noScreenshot, "Take a snapshot with mode screenshot before using coordinates.")
      }
      guard x >= 0, y >= 0, x <= Double(shot.width), y <= Double(shot.height) else {
        throw Failure(.invalidRequest, "\(xKey)/\(yKey) is outside the \(shot.width)x\(shot.height) screenshot.")
      }
      return CGPoint(
        x: shot.frame.minX + x * shot.frame.width / Double(shot.width),
        y: shot.frame.minY + y * shot.frame.height / Double(shot.height))
    default:
      throw Failure(.invalidRequest, "\(xKey) and \(yKey) must be given together.")
    }
  }

  private func requiredPoint(_ params: Params, pid: pid_t) throws -> CGPoint {
    guard let point = try optionalPoint(params, pid: pid) else {
      throw Failure(.invalidRequest, "This action needs ref or x/y.")
    }
    return point
  }

  private func windowFrame(_ pid: pid_t) throws -> CGRect {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 1.0)
    let window = sessions[pid]?.window ?? AX.element(app, kAXFocusedWindowAttribute)
      ?? AX.element(app, kAXMainWindowAttribute)
    guard let frame = window.flatMap(AX.frame), frame.width > 0, frame.height > 0 else {
      throw Failure(.noWindow, "No window to scroll.")
    }
    return frame
  }
}
