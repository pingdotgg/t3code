import ApplicationServices
import Foundation

enum AX {
  static func copy(_ element: AXUIElement, _ attribute: String) -> AnyObject? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attribute as CFString, &value) == .success else { return nil }
    return value
  }

  static func string(_ element: AXUIElement, _ attribute: String) -> String? {
    copy(element, attribute) as? String
  }

  static func element(_ element: AXUIElement, _ attribute: String) -> AXUIElement? {
    guard let value = copy(element, attribute), CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return unsafeBitCast(value, to: AXUIElement.self)
  }

  static func elements(_ value: AnyObject?) -> [AXUIElement] {
    guard let array = value as? [AnyObject] else { return [] }
    return array.compactMap {
      CFGetTypeID($0) == AXUIElementGetTypeID() ? unsafeBitCast($0, to: AXUIElement.self) : nil
    }
  }

  static func windows(of app: AXUIElement) throws -> [AXUIElement] {
    var value: CFTypeRef?
    let error = AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &value)
    switch error {
    case .success: return elements(value)
    case .noValue, .attributeUnsupported: return []
    case .apiDisabled: throw Failure(.accessibilityDenied)
    case .cannotComplete: throw Failure(.failed, "The app did not respond to accessibility requests.")
    default: throw Failure(.failed, "Reading the app's windows failed (\(error.name)).")
    }
  }

  static func frame(_ element: AXUIElement) -> CGRect? {
    guard let position = axValue(copy(element, kAXPositionAttribute)),
      let extent = axValue(copy(element, kAXSizeAttribute))
    else { return nil }
    var origin = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(position, .cgPoint, &origin), AXValueGetValue(extent, .cgSize, &size) else { return nil }
    return CGRect(origin: origin, size: size)
  }

  static func center(_ element: AXUIElement) throws -> CGPoint {
    guard let frame = frame(element), frame.width > 0, frame.height > 0 else {
      throw Failure(.failed, "The element has no on-screen frame.")
    }
    return CGPoint(x: frame.midX, y: frame.midY)
  }

  static func actions(_ element: AXUIElement) throws -> [String] {
    var names: CFArray?
    let error = AXUIElementCopyActionNames(element, &names)
    if error == .invalidUIElement || error == .apiDisabled { try check(error, "Reading the element's actions") }
    return (names as? [String]) ?? []
  }

  static func perform(_ element: AXUIElement, _ action: String) throws {
    let error = AXUIElementPerformAction(element, action as CFString)
    // An action that opens a modal blocks the app's reply past the timeout even though it ran.
    if error == .cannotComplete { return }
    try check(error, action)
  }

  static func setValue(_ element: AXUIElement, _ value: String) throws {
    var settable = DarwinBoolean(false)
    try check(AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable), "Reading the element")
    guard settable.boolValue else { throw Failure(.failed, "This element's value is not settable.") }
    let current = copy(element, kAXValueAttribute)
    let isNumeric = current.map { CFGetTypeID($0) == CFNumberGetTypeID() } ?? false
    let newValue: CFTypeRef = isNumeric ? (Double(value).map { NSNumber(value: $0) } ?? value as NSString) : value as NSString
    try check(AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, newValue), "Setting the value")
  }

  /// Replaces the selection (or inserts at the caret) and reports whether the text landed, since
  /// some apps accept the write and ignore it.
  static func insert(_ element: AXUIElement, _ text: String) -> Bool {
    var settable = DarwinBoolean(false)
    guard
      AXUIElementIsAttributeSettable(element, kAXSelectedTextAttribute as CFString, &settable) == .success,
      settable.boolValue
    else { return false }
    let before = string(element, kAXValueAttribute)
    guard AXUIElementSetAttributeValue(element, kAXSelectedTextAttribute as CFString, text as NSString) == .success
    else { return false }
    guard let before else { return true }
    return text.isEmpty || string(element, kAXValueAttribute) != before
  }

  static func check(_ error: AXError, _ what: String) throws {
    switch error {
    case .success: return
    case .invalidUIElement: throw Failure(.staleRef, "the element is gone")
    case .apiDisabled: throw Failure(.accessibilityDenied)
    default: throw Failure(.failed, "\(what) failed (\(error.name)).")
    }
  }

  static func quote(_ string: String) -> String {
    var out = "\""
    for scalar in string.unicodeScalars {
      switch scalar {
      case "\"": out += "\\\""
      case "\\": out += "\\\\"
      case "\n": out += "\\n"
      case "\r": out += "\\r"
      case "\t": out += "\\t"
      case _ where scalar.value < 0x20: out += String(format: "\\u%04x", scalar.value)
      default: out.unicodeScalars.append(scalar)
      }
    }
    return out + "\""
  }

  private static func axValue(_ value: AnyObject?) -> AXValue? {
    guard let value, CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
    return unsafeBitCast(value, to: AXValue.self)
  }
}

extension AXError {
  var name: String {
    switch self {
    case .success: "success"
    case .failure: "failure"
    case .illegalArgument: "illegal argument"
    case .invalidUIElement: "invalid element"
    case .cannotComplete: "cannot complete"
    case .attributeUnsupported: "attribute unsupported"
    case .actionUnsupported: "action unsupported"
    case .notImplemented: "not implemented"
    case .apiDisabled: "accessibility disabled"
    case .noValue: "no value"
    default: "AXError \(rawValue)"
    }
  }
}

/// AXUIElements compare by the UI object they name, so one element keeps its ref across reads.
struct ElementKey: Hashable {
  let element: AXUIElement

  func hash(into hasher: inout Hasher) { hasher.combine(CFHash(element)) }
  static func == (left: ElementKey, right: ElementKey) -> Bool { CFEqual(left.element, right.element) }
}

enum Secondary {
  case action(String)
  case set(String, Bool)
}

extension AX {
  /// What an element offers besides a click, named as the tree lists them.
  static func secondaryActions(_ element: AXUIElement) -> [(name: String, perform: Secondary)] {
    var offered: [(name: String, perform: Secondary)] = []
    var names: CFArray?
    if AXUIElementCopyActionNames(element, &names) == .success {
      for action in (names as? [String]) ?? [] {
        guard let name = shortName(action), !offered.contains(where: { $0.name == name }) else { continue }
        offered.append((name, .action(action)))
      }
    }
    for attribute in [kAXExpandedAttribute, kAXDisclosingAttribute] {
      guard let open = copy(element, attribute) as? NSNumber else { continue }
      var settable = DarwinBoolean(false)
      guard AXUIElementIsAttributeSettable(element, attribute as CFString, &settable) == .success, settable.boolValue
      else { continue }
      offered.append(open.boolValue ? ("collapse", .set(attribute, false)) : ("expand", .set(attribute, true)))
      break
    }
    return offered
  }

  private static func shortName(_ action: String) -> String? {
    if action == kAXPressAction || action == "AXScrollToVisible" { return nil }
    // Apps' own actions arrive as "Name:Move to Trash\nTarget:…".
    let raw =
      action.hasPrefix("Name:")
      ? String(action.dropFirst(5).prefix { $0 != "\n" })
      : action.hasPrefix("AX") ? String(action.dropFirst(2)) : action
    let words = raw.split { !$0.isLetter && !$0.isNumber }
    guard let first = words.first else { return nil }
    let rest = words.dropFirst().map { $0.prefix(1).uppercased() + $0.dropFirst() }
    return first.prefix(1).lowercased() + first.dropFirst() + rest.joined()
  }
}

struct Tree {
  private static let attributes = [
    kAXRoleAttribute, kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute,
    kAXEnabledAttribute, kAXFocusedAttribute, kAXSelectedAttribute, kAXExpandedAttribute, kAXDisclosingAttribute,
    kAXChildrenAttribute,
  ] as CFArray
  private static let containers: Set<String> = [
    "AXGroup", "AXUnknown", "AXSplitGroup", "AXScrollArea", "AXLayoutArea", "AXLayoutItem",
  ]
  private static let toggles: Set<String> = ["AXCheckBox", "AXRadioButton"]
  // The server shows a bounded part, or only what changed; it needs the whole tree to compare.
  private static let maxChars = 400_000
  private static let maxDepth = 50
  private static let maxVisited = 4_000
  private static let timeBudget: TimeInterval = 5

  private let known: [ElementKey: String]
  private(set) var nextRef: Int
  private(set) var seen: [ElementKey: String] = [:]
  private(set) var refs: [String: AXUIElement] = [:]
  private(set) var rootRef: String?
  private(set) var truncated = false
  private var lines: [String] = []
  private var length = 0
  private var visited = 0
  private var deadline = Date.distantFuture

  init(known: [ElementKey: String], nextRef: Int) {
    self.known = known
    self.nextRef = nextRef
  }

  var text: String { lines.joined(separator: "\n") }

  mutating func walk(_ root: AXUIElement) {
    deadline = Date().addingTimeInterval(Self.timeBudget)
    visit(root, depth: 0, axDepth: 0, parentName: "")
  }

  private mutating func visit(_ element: AXUIElement, depth: Int, axDepth: Int, parentName: String) {
    guard !truncated else { return }
    guard visited < Self.maxVisited, Date() < deadline else {
      truncated = true
      return
    }
    visited += 1
    AXUIElementSetMessagingTimeout(element, 1.0)
    var raw: CFArray?
    guard
      AXUIElementCopyMultipleAttributeValues(element, Self.attributes, AXCopyMultipleAttributeOptions(), &raw)
        == .success, let values = (raw as? [AnyObject])?.map(Self.present), values.count == 11
    else { return }

    let role = values[0] as? String ?? "AXUnknown"
    let subrole = values[1] as? String
    let isText = role == "AXStaticText"
    var name = Self.clean(Self.text(values[2]) ?? "")
    if name.isEmpty { name = Self.clean(Self.text(values[3]) ?? "") }
    var value: String?
    var states = ""
    if isText {
      let text = Self.clean(Self.text(values[4]) ?? "")
      if !text.isEmpty { name = text }
    } else if Self.toggles.contains(role) {
      if (values[4] as? NSNumber)?.intValue == 1 { states += " checked" }
    } else if subrole != "AXSecureTextField", let text = Self.text(values[4]) {
      let cleaned = Self.clean(text)
      if !cleaned.isEmpty { value = cleaned }
    }
    if Self.flag(values[6]) == true { states += " focused" }
    if Self.flag(values[5]) == false { states += " disabled" }
    if Self.flag(values[7]) == true { states += " selected" }
    if let open = Self.flag(values[8]) ?? Self.flag(values[9]) { states += open ? " expanded" : " collapsed" }

    let unnamedContainer = Self.containers.contains(role) && name.isEmpty && value == nil
    let skip = axDepth > 0 && (unnamedContainer || (isText && (name.isEmpty || name == parentName)))
    var childDepth = depth
    if !skip {
      var line = String(repeating: "  ", count: depth) + "- " + Self.roleName(role)
      if !name.isEmpty { line += " " + AX.quote(name) }
      if let value { line += " value=" + AX.quote(value) }
      line += states
      if !isText && !unnamedContainer {
        let offered = AX.secondaryActions(element).map(\.name)
        if !offered.isEmpty { line += " actions=" + offered.joined(separator: ",") }
      }
      let key = ElementKey(element: element)
      let ref: String
      if let existing = seen[key] ?? known[key] {
        ref = existing
      } else {
        ref = "e\(nextRef)"
        nextRef += 1
      }
      line += " [ref=\(ref)]"
      let added = line.utf16.count + (lines.isEmpty ? 0 : 1)
      guard length + added <= Self.maxChars else {
        truncated = true
        return
      }
      lines.append(line)
      length += added
      seen[key] = ref
      refs[ref] = element
      if axDepth == 0 { rootRef = ref }
      childDepth = depth + 1
    }

    let children = AX.elements(values[10])
    guard !children.isEmpty else { return }
    guard axDepth < Self.maxDepth else {
      truncated = true
      return
    }
    for child in children {
      visit(child, depth: childDepth, axDepth: axDepth + 1, parentName: name)
      if truncated { return }
    }
  }

  private static func present(_ value: AnyObject) -> AnyObject? {
    if value is NSNull { return nil }
    if CFGetTypeID(value) == AXValueGetTypeID(),
      AXValueGetType(unsafeBitCast(value, to: AXValue.self)) == .axError
    {
      return nil
    }
    return value
  }

  private static func flag(_ value: AnyObject?) -> Bool? {
    guard let value, CFGetTypeID(value) == CFBooleanGetTypeID() || CFGetTypeID(value) == CFNumberGetTypeID() else {
      return nil
    }
    return (value as? NSNumber)?.boolValue
  }

  private static func text(_ value: AnyObject?) -> String? {
    guard let value else { return nil }
    if let string = value as? String { return string }
    if let attributed = value as? NSAttributedString { return attributed.string }
    if CFGetTypeID(value) == CFBooleanGetTypeID() { return (value as? NSNumber)?.boolValue == true ? "1" : "0" }
    if CFGetTypeID(value) == CFNumberGetTypeID(), let number = value as? NSNumber {
      let double = number.doubleValue
      if double.rounded() == double, abs(double) < 1e15 { return String(Int64(double)) }
      return String(double)
    }
    return nil
  }

  private static func clean(_ string: String, limit: Int = 120) -> String {
    var out = ""
    var count = 0
    var pendingSpace = false
    for character in string {
      if character.isWhitespace {
        pendingSpace = count > 0
        continue
      }
      if count + (pendingSpace ? 1 : 0) >= limit { return out + "…" }
      if pendingSpace {
        out.append(" ")
        count += 1
        pendingSpace = false
      }
      out.append(character)
      count += 1
    }
    return out
  }

  private static func roleName(_ role: String) -> String {
    if role == "AXStaticText" { return "text" }
    let bare = role.hasPrefix("AX") ? String(role.dropFirst(2)) : role
    guard let first = bare.first else { return "unknown" }
    return first.lowercased() + bare.dropFirst()
  }
}
