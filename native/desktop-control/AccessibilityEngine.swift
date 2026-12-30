// Tandem's core tools (docs/internals/23_tandem-core-tools.md): the screen, windows and controls
// read and driven through the Accessibility API, so agents name things instead of guessing pixels.
// Every walk is bounded, and apps that stop answering time out.

import AppKit
import ApplicationServices

struct TandemFailure: Error {
  let code: String
  let message: String
  init(_ code: String, _ message: String) {
    self.code = code
    self.message = message
  }
}

// MARK: - Attributes

func axValue(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
  var value: CFTypeRef?
  return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

private func axString(_ element: AXUIElement, _ name: String) -> String? {
  axValue(element, name) as? String
}

func axElement(_ element: AXUIElement, _ name: String) -> AXUIElement? {
  guard let value = axValue(element, name), CFGetTypeID(value) == AXUIElementGetTypeID() else {
    return nil
  }
  return (value as! AXUIElement)
}

private func axElements(_ element: AXUIElement, _ name: String) -> [AXUIElement] {
  axValue(element, name) as? [AXUIElement] ?? []
}

private func axBool(_ element: AXUIElement, _ name: String) -> Bool? {
  axValue(element, name) as? Bool
}

func axFrame(_ element: AXUIElement) -> CGRect? {
  guard let position = axValue(element, kAXPositionAttribute),
    let size = axValue(element, kAXSizeAttribute)
  else { return nil }
  var origin = CGPoint.zero
  var extent = CGSize.zero
  guard AXValueGetValue(position as! AXValue, .cgPoint, &origin),
    AXValueGetValue(size as! AXValue, .cgSize, &extent)
  else { return nil }
  return CGRect(origin: origin, size: extent)
}

@discardableResult
private func axSet(_ element: AXUIElement, _ name: String, _ value: CFTypeRef) -> Bool {
  AXUIElementSetAttributeValue(element, name as CFString, value) == .success
}

func axRole(_ element: AXUIElement) -> String {
  let role = axString(element, kAXRoleAttribute) ?? ""
  return role.hasPrefix("AX") ? String(role.dropFirst(2)) : role
}

private func clipped(_ text: String, _ length: Int = 120) -> String {
  String(text.prefix(length))
}

private func axLabel(_ element: AXUIElement) -> String {
  for name in [kAXTitleAttribute, kAXDescriptionAttribute, kAXPlaceholderValueAttribute, kAXHelpAttribute] {
    if let text = axString(element, name), !text.isEmpty { return clipped(text) }
  }
  if let title = axElement(element, kAXTitleUIElementAttribute),
    let text = axString(title, kAXValueAttribute), !text.isEmpty
  {
    return clipped(text)
  }
  // A button or link often carries its words in a text child.
  for child in axElements(element, kAXChildrenAttribute).prefix(6) where axRole(child) == "StaticText" {
    if let text = axString(child, kAXValueAttribute), !text.isEmpty { return clipped(text) }
  }
  return ""
}

private func rectJSON(_ rect: CGRect) -> [String: Any] {
  [
    "x": Int(rect.minX.rounded()), "y": Int(rect.minY.rounded()),
    "width": Int(rect.width.rounded()), "height": Int(rect.height.rounded()),
  ]
}

private typealias GetWindow = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
private let getWindow: GetWindow? = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow")
  .map { unsafeBitCast($0, to: GetWindow.self) }

func windowId(_ element: AXUIElement) -> CGWindowID {
  var id: CGWindowID = 0
  _ = getWindow?(element, &id)
  return id
}

/// `contents` asks Electron and Chromium apps, which build their tree only on request, for theirs.
func application(_ pid: pid_t, contents: Bool = false) -> AXUIElement {
  let element = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(element, 1)
  if contents { axSet(element, "AXManualAccessibility", kCFBooleanTrue) }
  return element
}

// MARK: - Element handles

/// Short ids for the elements last handed out. An element seen again keeps its id.
final class ElementHandles {
  private var byId: [String: AXUIElement] = [:]
  private var previous: [String: AXUIElement] = [:]
  private var next = 1

  func beginRead() {
    previous = byId
    byId = [:]
  }

  func id(for element: AXUIElement) -> String {
    if let known = byId.first(where: { CFEqual($0.value, element) }) { return known.key }
    let id =
      previous.first(where: { CFEqual($0.value, element) })?.key
      ?? {
        defer { next += 1 }
        return "e-\(next)"
      }()
    byId[id] = element
    return id
  }

  func element(_ id: String) -> AXUIElement? { byId[id] }
}

private let handles = ElementHandles()

/// The element behind an id from the last read. On the request thread, as every use of the handles is.
func tandemElement(_ id: String) -> AXUIElement? { handles.element(id) }

// MARK: - Screens

private struct Screen {
  let id: CGDirectDisplayID
  let name: String
  let bounds: CGRect
  let visible: CGRect
  let main: Bool
}

private func screens() -> [Screen] {
  onMain {
    let primaryHeight = CGDisplayBounds(CGMainDisplayID()).height
    return displays().map { display in
      let screen = NSScreen.screens.first {
        ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value
          == display.id
      }
      return Screen(
        id: display.id, name: screen?.localizedName ?? "Display",
        bounds: display.bounds,
        visible: screen.map { globalRect(fromCocoa: $0.visibleFrame, primaryHeight: primaryHeight) }
          ?? display.bounds,
        main: display.main)
    }
  }
}

private func screen(of rect: CGRect, in all: [Screen]) -> Screen {
  all[displayIndex(of: rect, in: all.map(\.bounds))]
}

// MARK: - Windows

private struct AppWindow {
  let element: AXUIElement
  let app: NSRunningApplication
  let id: CGWindowID
  let title: String
  let bounds: CGRect
  let minimized: Bool
  let frontmost: Bool

  var appName: String { app.localizedName ?? "" }

  func json(_ all: [Screen]) -> [String: Any] {
    [
      "windowId": Int(id), "app": appName, "title": clipped(title, 200),
      "displayId": Int(screen(of: bounds, in: all).id), "bounds": rectJSON(bounds),
      "minimized": minimized, "frontmost": frontmost,
    ]
  }
}

private func onScreenWindows() -> [[String: Any]] {
  CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID)
    as? [[String: Any]] ?? []
}

private func frontApp() -> NSRunningApplication? { NSWorkspace.shared.frontmostApplication }

private func appWindow(_ element: AXUIElement, of app: NSRunningApplication, focused: AXUIElement?)
  -> AppWindow?
{
  guard let bounds = axFrame(element), bounds.width > 1, bounds.height > 1 else { return nil }
  return AppWindow(
    element: element, app: app, id: windowId(element),
    title: axString(element, kAXTitleAttribute) ?? "", bounds: bounds,
    minimized: axBool(element, kAXMinimizedAttribute) ?? false,
    frontmost: focused.map { CFEqual($0, element) } ?? false)
}

/// Regular apps' windows, front to back; windows not on screen (minimized) come last.
private func appWindows() -> [AppWindow] {
  var order: [CGWindowID: Int] = [:]
  for (index, info) in onScreenWindows().enumerated() {
    if let number = info[kCGWindowNumber as String] as? Int { order[CGWindowID(number)] = index }
  }
  let front = frontApp()
  var windows: [AppWindow] = []
  for app in NSWorkspace.shared.runningApplications
  where app.activationPolicy == .regular && app.processIdentifier != getpid() {
    let element = application(app.processIdentifier)
    let focused =
      app.processIdentifier == front?.processIdentifier
      ? axElement(element, kAXFocusedWindowAttribute) : nil
    for window in axElements(element, kAXWindowsAttribute) {
      if let found = appWindow(window, of: app, focused: focused) { windows.append(found) }
    }
  }
  return windows.enumerated().sorted {
    (order[$0.element.id] ?? Int.max, $0.offset) < (order[$1.element.id] ?? Int.max, $1.offset)
  }.map(\.element)
}

// MARK: - Walking

private let actionableRoles: Set<String> = [
  "Button", "Link", "TextField", "TextArea", "CheckBox", "RadioButton", "PopUpButton",
  "MenuButton", "MenuItem", "ComboBox", "Slider", "DisclosureTriangle", "Incrementor",
  "ColorWell", "Tab",
]
private let pressableOnlyRoles: Set<String> = ["Group", "Image", "StaticText", "Cell", "Row"]

private func isActionable(_ element: AXUIElement, role: String) -> Bool {
  if actionableRoles.contains(role) { return true }
  guard pressableOnlyRoles.contains(role) else { return false }
  var actions: CFArray?
  AXUIElementCopyActionNames(element, &actions)
  return (actions as? [String])?.contains(kAXPressAction) ?? false
}

/// Breadth-first, at most `budget` nodes and two seconds. `visit` returns false to stop.
/// Returns false when the walk was cut short.
@discardableResult
private func walk(_ roots: [AXUIElement], budget: Int = 2500, _ visit: (AXUIElement, String) -> Bool)
  -> Bool
{
  var queue = roots.map { ($0, 0) }
  var index = 0
  let deadline = Date().addingTimeInterval(2)
  while index < queue.count {
    if index >= budget || Date() > deadline { return false }
    let (element, depth) = queue[index]
    index += 1
    if !visit(element, axRole(element)) { return false }
    if depth < 30 {
      for child in axElements(element, kAXChildrenAttribute) where queue.count < budget * 2 {
        queue.append((child, depth + 1))
      }
    }
  }
  return true
}

// MARK: - Dialogs

private let permissionProcesses: Set<String> = [
  "com.apple.UserNotificationCenter", "com.apple.coreservices.uiagent",
  "com.apple.SecurityAgent", "com.apple.accessibility.universalAccessAuthWarn",
  "com.apple.tccd",
]

private struct OpenDialog {
  let element: AXUIElement
  let app: NSRunningApplication
  let kind: String
  let title: String
  let message: String
  let bounds: CGRect
  let buttons: [(element: AXUIElement, label: String)]
}

private func describeDialog(_ element: AXUIElement, of app: NSRunningApplication, kind: String)
  -> OpenDialog
{
  var buttons: [(element: AXUIElement, label: String)] = []
  var messages: [String] = []
  walk([element], budget: 200) { child, role in
    if role == "Button" && buttons.count < 12 {
      // Window close and zoom buttons carry a subrole and no words.
      let label = axLabel(child)
      if !label.isEmpty { buttons.append((child, label)) }
    } else if role == "StaticText" && messages.count < 4 {
      if let text = axString(child, kAXValueAttribute), !text.isEmpty { messages.append(text) }
    }
    return true
  }
  let named: String =
    permissionProcesses.contains(app.bundleIdentifier ?? "")
    ? "permission"
    : buttons.contains { $0.label == "Save" } ? "save" : kind
  return OpenDialog(
    element: element, app: app, kind: named,
    title: axString(element, kAXTitleAttribute) ?? "",
    message: clipped(messages.joined(separator: " "), 300),
    bounds: axFrame(element) ?? .zero, buttons: buttons)
}

/// Sheets, alerts, permission and save prompts of every app with a window, on any display.
private func openDialogs() -> [OpenDialog] {
  var pids: [pid_t] = []
  for info in onScreenWindows() {
    if let pid = info[kCGWindowOwnerPID as String] as? pid_t, pid != getpid(), !pids.contains(pid) {
      pids.append(pid)
    }
  }
  var dialogs: [OpenDialog] = []
  for pid in pids.prefix(30) {
    guard let app = NSRunningApplication(processIdentifier: pid) else { continue }
    let permission = permissionProcesses.contains(app.bundleIdentifier ?? "")
    if app.activationPolicy == .prohibited && !permission { continue }
    for window in axElements(application(pid), kAXWindowsAttribute) {
      if dialogs.count >= 10 { return dialogs }
      let subrole = axString(window, kAXSubroleAttribute) ?? ""
      let sheets = axElements(window, kAXChildrenAttribute).filter { axRole($0) == "Sheet" }
      for sheet in sheets { dialogs.append(describeDialog(sheet, of: app, kind: "sheet")) }
      if subrole == kAXSystemDialogSubrole {
        dialogs.append(describeDialog(window, of: app, kind: "alert"))
      } else if permission || subrole == kAXDialogSubrole || axBool(window, kAXModalAttribute) == true {
        dialogs.append(describeDialog(window, of: app, kind: "dialog"))
      }
    }
  }
  return dialogs.filter { permissionProcesses.contains($0.app.bundleIdentifier ?? "") || !$0.buttons.isEmpty }
}

// MARK: - Read screen

private func focusedElement() -> AXUIElement? {
  guard let app = frontApp() else { return nil }
  return axElement(application(app.processIdentifier, contents: true), kAXFocusedUIElementAttribute)
}

private func focusedWindow() -> AXUIElement? {
  guard let app = frontApp() else { return nil }
  return axElement(application(app.processIdentifier, contents: true), kAXFocusedWindowAttribute)
}

private func readScreen(_ request: [String: Any]) -> [String: Any] {
  let limit = request["limit"] as? Int ?? 40
  let hubApp = request["hubApp"] as? String ?? "The Hub"
  let all = screens()
  let windows = appWindows()
  let dialogs = openDialogs()
  let front = frontApp()
  let pointer = pointerLocation()
  let focusWindow = focusedWindow()
  let frontWindow = windows.first { $0.frontmost }
  let active =
    frontWindow.map { screen(of: $0.bounds, in: all) }
    ?? all.first { $0.bounds.contains(pointer) } ?? all[0]
  let hubDisplays = Set(
    windows.filter { $0.appName == hubApp && !$0.minimized }.map { screen(of: $0.bounds, in: all).id })
  func displayJSON(_ display: Screen) -> [String: Any] {
    [
      "id": Int(display.id), "name": display.name, "bounds": rectJSON(display.bounds),
      "main": display.main, "hasPointer": display.bounds.contains(pointer),
      "hasFrontmostWindow": frontWindow != nil && display.id == active.id,
      "hasHub": hubDisplays.contains(display.id),
    ]
  }

  handles.beginRead()
  var elements: [[String: Any]] = []
  var more = false
  var seen: [AXUIElement] = []
  func add(_ element: AXUIElement, role: String) {
    guard !seen.contains(where: { CFEqual($0, element) }), let frame = axFrame(element),
      frame.width > 1, frame.height > 1, all.contains(where: { $0.bounds.intersects(frame) })
    else { return }
    if elements.count >= limit {
      more = true
      return
    }
    seen.append(element)
    elements.append([
      "elementId": handles.id(for: element), "role": role, "label": axLabel(element),
      "frame": rectJSON(frame), "enabled": axBool(element, kAXEnabledAttribute) ?? true,
    ])
  }
  let dialogJSON: [[String: Any]] = dialogs.map { dialog in
    for button in dialog.buttons { add(button.element, role: "Button") }
    return [
      "app": dialog.app.localizedName ?? "", "kind": dialog.kind, "title": clipped(dialog.title, 200),
      "message": dialog.message, "displayId": Int(screen(of: dialog.bounds, in: all).id),
      "buttons": dialog.buttons.map {
        ["elementId": handles.id(for: $0.element), "label": $0.label]
      },
    ]
  }
  var roots = dialogs.filter { $0.app.processIdentifier == front?.processIdentifier }.map(\.element)
  if let focusWindow { roots.append(focusWindow) }
  let complete = walk(roots) { element, role in
    if isActionable(element, role: role) { add(element, role: role) }
    return !more
  }

  var focused: Any = NSNull()
  if let element = focusedElement() {
    let value = axValue(element, kAXValueAttribute)
    focused = [
      "role": axRole(element), "label": axLabel(element),
      "value": clipped((value as? String) ?? (value as? NSNumber)?.stringValue ?? ""),
    ]
  }
  let browser = TandemBrowserApp.allCases.first { $0.bundleId == front?.bundleIdentifier }
  return [
    "activeDisplay": displayJSON(active),
    "displays": all.map(displayJSON),
    "frontmostApp": front?.localizedName as Any? ?? NSNull(),
    "windowTitle": focusWindow.flatMap { axString($0, kAXTitleAttribute) }.map { clipped($0, 200) }
      as Any? ?? NSNull(),
    "url": browser.flatMap(activeTabURL) as Any? ?? NSNull(),
    "focusedField": focused,
    "openDialogs": dialogJSON,
    "windows": windows.prefix(20).map { $0.json(all) },
    "windowsTotal": windows.count,
    "elements": elements,
    "truncated": more || !complete || windows.count > 20,
  ]
}

// MARK: - Act on an element

private func normalizedRole(_ role: String) -> String {
  let lower = role.lowercased()
  return lower.hasPrefix("ax") ? String(lower.dropFirst(2)) : lower
}

private func findElement(_ request: [String: Any], action: String) throws -> AXUIElement {
  let dialogButtons = { openDialogs().flatMap(\.buttons) }
  if let id = request["elementId"] as? String {
    guard let element = handles.element(id), axValue(element, kAXRoleAttribute) != nil else {
      throw TandemFailure(
        "stale-element", "Element \(id) is gone. Call tandem_read_screen for current ids.")
    }
    if action == "dialog_button" && !dialogButtons().contains(where: { CFEqual($0.element, element) }) {
      throw TandemFailure(
        "not-found", "\(id) is not a button of an open dialog. Call tandem_read_screen.")
    }
    return element
  }
  guard let name = (request["targetName"] as? String)?.lowercased(), !name.isEmpty else {
    throw TandemFailure("invalid", "Give elementId or targetName. Call tandem_read_screen to see both.")
  }
  let role = (request["role"] as? String).map(normalizedRole)
  var candidates: [(element: AXUIElement, label: String, role: String)] = []
  func consider(_ element: AXUIElement, _ label: String, _ found: String) {
    guard label.lowercased().contains(name), role == nil || found.lowercased() == role,
      !candidates.contains(where: { CFEqual($0.element, element) })
    else { return }
    candidates.append((element, label, found))
  }
  for button in dialogButtons() { consider(button.element, button.label, "Button") }
  if action != "dialog_button", let window = focusedWindow() {
    walk([window]) { element, found in
      if isActionable(element, role: found) { consider(element, axLabel(element), found) }
      return candidates.count < 50
    }
  }
  let exact = candidates.filter { $0.label.lowercased() == name }
  let matches = exact.isEmpty ? candidates : exact
  if matches.isEmpty {
    throw TandemFailure(
      "not-found", "No element matches that targetName. Call tandem_read_screen and pass an elementId.")
  }
  if matches.count > 1 {
    let listed = matches.prefix(5).map { "\(handles.id(for: $0.element)) (\($0.role) \($0.label))" }
    throw TandemFailure(
      "ambiguous", "Several elements match: \(listed.joined(separator: ", ")). Pass one as elementId.")
  }
  return matches[0].element
}

private struct ScreenState {
  let app: String
  let title: String
  let focus: String
  let dialogs: Int

  static func now() -> ScreenState {
    ScreenState(
      app: frontApp()?.localizedName ?? "",
      title: focusedWindow().flatMap { axString($0, kAXTitleAttribute) } ?? "",
      focus: focusedElement().map { "\(axRole($0)) \(axLabel($0))" } ?? "",
      dialogs: openDialogs().count)
  }

  func changes(to after: ScreenState) -> String {
    var changes: [String] = []
    if app != after.app { changes.append("Front app changed to \(after.app).") }
    if title != after.title { changes.append("Window title changed to \"\(clipped(after.title, 200))\".") }
    if focus != after.focus { changes.append("Focus moved to \(after.focus).") }
    if after.dialogs > dialogs { changes.append("A dialog opened.") }
    if after.dialogs < dialogs { changes.append("A dialog closed.") }
    return changes.isEmpty ? "No change seen in the front app, title, focus or dialogs." : changes.joined(separator: " ")
  }
}

private func windowShows(_ text: String) -> Bool {
  var roots = openDialogs().map(\.element)
  if let window = focusedWindow() { roots.append(window) }
  var found = false
  walk(roots) { element, _ in
    for name in [kAXValueAttribute, kAXTitleAttribute, kAXDescriptionAttribute] {
      if axString(element, name)?.lowercased().contains(text) == true { found = true }
    }
    return !found
  }
  return found
}

private func waitMatched(_ condition: [String: Any]) -> Bool {
  if let title = (condition["windowTitle"] as? String)?.lowercased() {
    let current = focusedWindow().flatMap { axString($0, kAXTitleAttribute) }?.lowercased()
    if current?.contains(title) != true { return false }
  }
  if condition["dialogGone"] as? Bool == true && !openDialogs().isEmpty { return false }
  if let text = (condition["text"] as? String)?.lowercased(), !windowShows(text) { return false }
  return true
}

private func actElement(_ request: [String: Any]) throws -> [String: Any] {
  let action = request["action"] as? String ?? ""
  let value = request["value"] as? String
  if action == "set_value" && value == nil {
    throw TandemFailure("invalid", "set_value needs value.")
  }
  let element = try findElement(request, action: action)
  let id = request["elementId"] as? String ?? handles.id(for: element)
  var acted: [String: Any] = ["elementId": id, "role": axRole(element), "label": axLabel(element)]
  // Where a card about this element goes, read before the action can take the element away.
  if onMain({ launcher.sessionVoice }), let frame = axFrame(element),
    let window = axElement(element, kAXWindowAttribute).map(windowId), window != 0
  {
    acted["windowId"] = Int(window)
    acted["rect"] = ["x": frame.minX, "y": frame.minY, "width": frame.width, "height": frame.height]
  }
  let before = ScreenState.now()
  if stopRequested() { throw Stopped() }
  notePosted()
  switch action {
  case "press", "dialog_button":
    let result = AXUIElementPerformAction(element, kAXPressAction as CFString)
    // cannotComplete: the app is busy, often because the press opened something modal.
    if result != .success && result != .cannotComplete {
      throw TandemFailure(
        "unsupported",
        "\(id) does not take a press. Call tandem_read_screen for another element, or click it with desktop_act.")
    }
  case "focus":
    if !axSet(element, kAXFocusedAttribute, kCFBooleanTrue) {
      throw TandemFailure("unsupported", "\(id) cannot take focus. Try action press.")
    }
  case "set_value":
    if !axSet(element, kAXValueAttribute, (value ?? "") as CFString) {
      throw TandemFailure(
        "unsupported", "\(id) does not take a value. Focus it, then type with desktop_act.")
    }
  default:
    throw TandemFailure("invalid", "Unknown action.")
  }
  var matched: Any = NSNull()
  if let condition = request["waitFor"] as? [String: Any] {
    let timeout = min(max(condition["timeoutMs"] as? Int ?? 3000, 0), 10_000)
    let deadline = Date().addingTimeInterval(Double(timeout) / 1000)
    var met = waitMatched(condition)
    while !met && Date() < deadline && !stopRequested() {
      Thread.sleep(forTimeInterval: 0.2)
      met = waitMatched(condition)
    }
    matched = met
  } else {
    Thread.sleep(forTimeInterval: 0.2)
  }
  return [
    "ok": true, "actedElement": acted, "waitMatched": matched,
    "changedSummary": before.changes(to: ScreenState.now()),
  ]
}

// MARK: - List and manage windows

private func listWindows(_ request: [String: Any]) -> [String: Any] {
  let limit = request["limit"] as? Int ?? 30
  let app = (request["app"] as? String)?.lowercased()
  let display = request["displayId"] as? Int
  let all = screens()
  let matched = appWindows().filter {
    (app == nil || $0.appName.lowercased() == app)
      && (display == nil || Int(screen(of: $0.bounds, in: all).id) == display)
  }
  return [
    "windows": matched.prefix(limit).map { $0.json(all) },
    "total": matched.count,
    "truncated": matched.count > limit,
  ]
}

private func targetWindow(_ request: [String: Any]) throws -> AppWindow {
  let windows = appWindows()
  if let id = request["windowId"] as? Int {
    if let found = windows.first(where: { Int($0.id) == id }) { return found }
    throw TandemFailure("not-found", "No window \(id). Call tandem_list_windows.")
  }
  guard let app = (request["app"] as? String)?.lowercased() else {
    throw TandemFailure("invalid", "Give windowId or app. Call tandem_list_windows.")
  }
  let title = (request["titleContains"] as? String)?.lowercased()
  let found = windows.first {
    $0.appName.lowercased() == app && (title == nil || $0.title.lowercased().contains(title!))
  }
  if let found { return found }
  throw TandemFailure("not-found", "No window matches that app and title. Call tandem_list_windows.")
}

private func setFrame(_ window: AXUIElement, _ rect: CGRect) throws {
  var origin = rect.origin
  var size = rect.size
  guard let position = AXValueCreate(.cgPoint, &origin), let extent = AXValueCreate(.cgSize, &size)
  else { return }
  // Twice around: macOS clips a size to the display the window is still on.
  let moved = axSet(window, kAXPositionAttribute, position)
  let sized = axSet(window, kAXSizeAttribute, extent)
  axSet(window, kAXPositionAttribute, position)
  axSet(window, kAXSizeAttribute, extent)
  if !moved && !sized {
    throw TandemFailure(
      "unsupported", "That window cannot be moved or resized (it may be full screen). Call tandem_read_screen.")
  }
}

private func manageWindow(_ request: [String: Any]) throws -> [String: Any] {
  let action = request["action"] as? String ?? ""
  if action == "switch_space" {
    guard let direction = request["spaceDirection"] as? String else {
      throw TandemFailure("invalid", "switch_space needs spaceDirection left or right.")
    }
    // The system shortcuts "Move left a space" and "Move right a space".
    let result = try run(step: ["kind": "hotkey", "id": direction == "left" ? 79 : 81])
    if result["status"] as? String != "done" {
      throw TandemFailure(
        "hotkey-off",
        "That space shortcut is turned off. The user can set it in System Settings > Keyboard > Keyboard Shortcuts.")
    }
    return ["ok": true, "window": NSNull()]
  }
  let window = try targetWindow(request)
  let all = screens()
  let current = screen(of: window.bounds, in: all)
  var target = current
  if let id = request["displayId"] as? Int {
    guard let found = all.first(where: { Int($0.id) == id }) else {
      throw TandemFailure("not-found", "No display \(id). Call tandem_read_screen for display ids.")
    }
    target = found
  }
  let bounds = request["bounds"] as? [String: Any] ?? [:]
  func number(_ key: String) -> CGFloat? { (bounds[key] as? Int).map { CGFloat($0) } }
  if stopRequested() { throw Stopped() }
  notePosted()
  if window.minimized { axSet(window.element, kAXMinimizedAttribute, kCFBooleanFalse) }
  var frame = window.bounds
  switch action {
  case "focus":
    break
  case "move":
    if number("x") == nil && number("y") == nil {
      if request["displayId"] == nil {
        throw TandemFailure("invalid", "move needs bounds x and y, or displayId.")
      }
      frame = movedRect(window.bounds, from: current.visible, to: target.visible)
    } else {
      frame.origin = CGPoint(x: number("x") ?? frame.minX, y: number("y") ?? frame.minY)
    }
    try setFrame(window.element, frame)
  case "resize":
    if number("width") == nil && number("height") == nil {
      throw TandemFailure("invalid", "resize needs bounds width or height.")
    }
    frame.size = CGSize(width: number("width") ?? frame.width, height: number("height") ?? frame.height)
    try setFrame(window.element, frame)
  default:
    guard let tile = TandemTile(rawValue: action) else {
      throw TandemFailure("invalid", "Unknown action.")
    }
    try setFrame(window.element, tileRect(tile, in: target.visible))
  }
  axSet(window.element, kAXMainAttribute, kCFBooleanTrue)
  AXUIElementPerformAction(window.element, kAXRaiseAction as CFString)
  if action == "focus" {
    axSet(application(window.app.processIdentifier), kAXFrontmostAttribute, kCFBooleanTrue)
    window.app.activate()
  }
  Thread.sleep(forTimeInterval: 0.2)
  let focused = axElement(application(window.app.processIdentifier), kAXFocusedWindowAttribute)
  let isFront = frontApp()?.processIdentifier == window.app.processIdentifier
  let updated = appWindow(window.element, of: window.app, focused: isFront ? focused : nil) ?? window
  return ["ok": true, "window": updated.json(screens())]
}

// MARK: - Dispatch

/// One core tool request: `result` on success, else a `failure` with a code and what to do next.
func tandemRequest(_ op: String, _ request: [String: Any]) -> [String: Any] {
  do {
    let result: [String: Any] =
      switch op {
      case "read_screen": readScreen(request)
      case "act_element": try actElement(request)
      case "list_windows": listWindows(request)
      case "manage_window": try manageWindow(request)
      case "list_tabs": try listTabs(request)
      default: try manageTab(request)
      }
    return ["result": result]
  } catch let failure as TandemFailure {
    return ["failure": ["code": failure.code, "message": failure.message]]
  } catch is Stopped {
    return [
      "failure": [
        "code": "stopped",
        "message": "The user stopped Tandem or sent a new request, so nothing more was done.",
      ]
    ]
  } catch {
    return ["failure": ["code": "failed", "message": error.localizedDescription]]
  }
}
