import CoreGraphics
import Foundation

// Every event is posted to the target pid only, never to a system event tap, so the user's
// pointer, focus and keyboard state stay untouched. The private source keeps synthetic
// modifiers out of the user's combined keyboard state.
enum Input {
  private static let source = CGEventSource(stateID: .privateState)

  /// A key combo such as "cmd+shift+t": modifiers, then at most one ordinary key.
  struct Combo {
    let flags: CGEventFlags
    let code: CGKeyCode?
  }

  static func combo(_ text: String) throws -> Combo {
    var parts = text.split(separator: "+", omittingEmptySubsequences: false).map(String.init)
    if text == "+" || text.hasSuffix("++") {
      parts.removeLast()
      parts[parts.count - 1] = "+"
    }
    var flags: CGEventFlags = []
    var code: CGKeyCode?
    for (index, part) in parts.enumerated() {
      if part.count > 1, let flag = modifier(named: part) {
        flags.insert(flag)
        continue
      }
      guard index == parts.count - 1, let key = key(named: part) else {
        throw Failure(.invalidRequest, "Unknown key \(AX.quote(part)) in \(AX.quote(text)).")
      }
      flags.formUnion(key.flags)
      code = key.code
    }
    return Combo(flags: flags, code: code)
  }

  static func click(
    pid: pid_t, at point: CGPoint, button: CGMouseButton, clicks: Int, combo: Combo? = nil, hold: Double = 0
  ) async throws {
    let types: (down: CGEventType, up: CGEventType) =
      switch button {
      case .right: (.rightMouseDown, .rightMouseUp)
      case .center: (.otherMouseDown, .otherMouseUp)
      default: (.leftMouseDown, .leftMouseUp)
      }
    let target = try onScreenWindow(pid: pid, at: point)
    let flags = combo?.flags ?? []
    if let code = combo?.code { try key(pid: pid, code: code, flags: flags, down: true) }
    for clickState in 1...clicks {
      for type in [types.down, types.up] {
        if type == types.up, hold > 0 { try await Task.sleep(nanoseconds: UInt64(hold * 1_000_000_000)) }
        let event = try mouseEvent(type, at: point, button: button)
        event.setIntegerValueField(.mouseEventClickState, value: Int64(clickState))
        if !flags.isEmpty { event.flags = flags }
        mark(event, window: target)
        event.postToPid(pid)
      }
    }
    if let code = combo?.code { try key(pid: pid, code: code, flags: flags, down: false) }
  }

  /// Pixel deltas, negative y scrolling down, sent in steps apps take as one gesture.
  static func scroll(pid: pid_t, at point: CGPoint, pixels: (x: Double, y: Double)) throws {
    let window = try onScreenWindow(pid: pid, at: point)
    let steps = max(1, Int((max(abs(pixels.x), abs(pixels.y)) / 400).rounded(.up)))
    for _ in 0..<steps {
      guard
        let event = CGEvent(
          scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2,
          wheel1: Int32((pixels.y / Double(steps)).rounded()), wheel2: Int32((pixels.x / Double(steps)).rounded()),
          wheel3: 0)
      else { throw Failure(.failed, "Could not create a scroll event.") }
      event.location = point
      mark(event, window: window)
      event.postToPid(pid)
    }
  }

  static func type(pid: pid_t, text: String) throws {
    var chunk: [UniChar] = []
    func flush() throws {
      guard !chunk.isEmpty else { return }
      for down in [true, false] {
        let event = try keyEvent(0, down: down, flags: [])
        event.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
        event.postToPid(pid)
      }
      chunk.removeAll()
    }
    let normalized = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
    for scalar in normalized.unicodeScalars {
      if scalar == "\n" {
        try flush()
        try press(pid: pid, code: 36, flags: [])
        continue
      }
      let units = Array(String(scalar).utf16)
      if chunk.count + units.count > 20 { try flush() }
      chunk += units
    }
    try flush()
  }

  static func press(pid: pid_t, code: CGKeyCode, flags: CGEventFlags) throws {
    for down in [true, false] {
      try key(pid: pid, code: code, flags: flags, down: down)
    }
  }

  static func key(pid: pid_t, code: CGKeyCode, flags: CGEventFlags, down: Bool) throws {
    try keyEvent(code, down: down, flags: flags).postToPid(pid)
  }

  static func drag(pid: pid_t, from start: CGPoint, to end: CGPoint) throws {
    let target = try onScreenWindow(pid: pid, at: start)
    func post(_ type: CGEventType, _ point: CGPoint) throws {
      let event = try mouseEvent(type, at: point, button: .left)
      mark(event, window: target)
      event.postToPid(pid)
    }
    let steps = 10
    try post(.leftMouseDown, start)
    for step in 1...steps {
      usleep(15_000)
      let t = CGFloat(step) / CGFloat(steps)
      try post(.leftMouseDragged, CGPoint(x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t))
    }
    usleep(15_000)
    try post(.leftMouseUp, end)
  }

  static func modifier(named name: String) -> CGEventFlags? {
    switch name.lowercased() {
    case "cmd", "command", "super", "meta", "win": .maskCommand
    case "shift": .maskShift
    case "option", "opt", "alt": .maskAlternate
    case "control", "ctrl": .maskControl
    case "fn": .maskSecondaryFn
    default: nil
    }
  }

  /// xdotool-style names ("Return", "Page_Up", "KP_0", "minus") or one character.
  static func key(named name: String) -> (code: CGKeyCode, flags: CGEventFlags)? {
    if name.count == 1, let character = name.first {
      if character.isUppercase, let lower = character.lowercased().first, let code = ansi[lower] {
        return (code, .maskShift)
      }
      if let code = ansi[character] { return (code, []) }
      if let base = shifted[character], let code = ansi[base] { return (code, .maskShift) }
      return nil
    }
    let navigation: CGEventFlags = .maskSecondaryFn
    let arrow: CGEventFlags = [.maskSecondaryFn, .maskNumericPad]
    let pad: CGEventFlags = .maskNumericPad
    let normalized = name.lowercased().replacingOccurrences(of: "_", with: "")
    switch normalized {
    case "enter", "return": return (36, [])
    case "kpenter": return (76, pad)
    case "tab": return (48, [])
    case "escape", "esc": return (53, [])
    case "space": return (49, [])
    case "backspace": return (51, [])
    case "delete", "del", "forwarddelete": return (117, navigation)
    case "arrowup", "up": return (126, arrow)
    case "arrowdown", "down": return (125, arrow)
    case "arrowleft", "left": return (123, arrow)
    case "arrowright", "right": return (124, arrow)
    case "home": return (115, navigation)
    case "end": return (119, navigation)
    case "pageup", "prior": return (116, navigation)
    case "pagedown", "next": return (121, navigation)
    case "insert", "help": return (114, navigation)
    case "minus": return (27, [])
    case "equal": return (24, [])
    case "plus": return (24, .maskShift)
    case "comma": return (43, [])
    case "period": return (47, [])
    case "slash": return (44, [])
    case "backslash": return (42, [])
    case "semicolon": return (41, [])
    case "apostrophe", "quoteright": return (39, [])
    case "grave", "quoteleft": return (50, [])
    case "bracketleft": return (33, [])
    case "bracketright": return (30, [])
    case "kpdecimal": return (65, pad)
    case "kpmultiply": return (67, pad)
    case "kpadd": return (69, pad)
    case "kpsubtract": return (78, pad)
    case "kpdivide": return (75, pad)
    case "kpequal": return (81, pad)
    default: break
    }
    let keypad: [CGKeyCode] = [82, 83, 84, 85, 86, 87, 88, 89, 91, 92]
    if normalized.hasPrefix("kp"), let digit = Int(normalized.dropFirst(2)), (0...9).contains(digit) {
      return (keypad[digit], pad)
    }
    let functionKeys: [CGKeyCode] = [
      122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111, 105, 107, 113, 106, 64, 79, 80, 90,
    ]
    if normalized.hasPrefix("f"), let number = Int(normalized.dropFirst()), (1...20).contains(number) {
      return (functionKeys[number - 1], navigation)
    }
    return nil
  }

  private static let ansi: [Character: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13,
    "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25,
    "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "l": 37, "j": 38,
    "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "`": 50, " ": 49,
  ]

  private static let shifted: [Character: Character] = [
    "~": "`", "!": "1", "@": "2", "#": "3", "$": "4", "%": "5", "^": "6", "&": "7", "*": "8", "(": "9", ")": "0",
    "_": "-", "+": "=", "{": "[", "}": "]", "|": "\\", ":": ";", "\"": "'", "<": ",", ">": ".", "?": "/",
  ]

  private static func keyEvent(_ code: CGKeyCode, down: Bool, flags: CGEventFlags) throws -> CGEvent {
    guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else {
      throw Failure(.failed, "Could not create a keyboard event.")
    }
    event.flags = flags
    return event
  }

  private static func mouseEvent(_ type: CGEventType, at point: CGPoint, button: CGMouseButton) throws -> CGEvent {
    guard let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: button)
    else { throw Failure(.failed, "Could not create a mouse event.") }
    return event
  }

  private static func mark(_ event: CGEvent, window: CGWindowID?) {
    guard let window else { return }
    event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(window))
    event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(window))
  }

  // A window that is hidden, minimized or on another Space gets no input at a point, and showing
  // it would take the user's screen, so pointer input fails instead.
  private static func onScreenWindow(pid: pid_t, at point: CGPoint) throws -> CGWindowID {
    guard let window = windowNumber(pid: pid, at: point) else {
      throw Failure(
        .failed,
        "No visible window of this app is under that point; it may be hidden, minimized or on another Space. Use a ref instead.")
    }
    return window
  }

  // Window bounds and owner pids are readable without Screen Recording; only titles are not.
  private static func windowNumber(pid: pid_t, at point: CGPoint) -> CGWindowID? {
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
      as? [[String: Any]] ?? []
    for info in list {
      guard (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
        let number = (info[kCGWindowNumber as String] as? NSNumber)?.uint32Value,
        let bounds = info[kCGWindowBounds as String] as? NSDictionary,
        let rect = CGRect(dictionaryRepresentation: bounds), rect.contains(point)
      else { continue }
      return number
    }
    return nil
  }
}
