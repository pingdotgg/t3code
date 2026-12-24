internal import ObjectiveC
internal import NitroModules
public import UIKit

/// Global hardware keyboard command manager for T3 Nitro.
/// `AppDelegate` exposes its `keyCommands` so shortcuts work across every tab, pushed screen,
/// focused text field, and presented sheet without injecting hidden first-responder views.
@MainActor
public final class T3HardwareKeyboardManager {
  public static let shared = T3HardwareKeyboardManager()
  public static let commandSelector = Selector(("handleT3HardwareKeyboardCommand:"))

  private var shortcuts: [HardwareShortcut] = []
  private var listener: (any Callback<(String), Void>)?
  private var keyListener: (any Callback<(HardwareKeyPress), Void>)?
  private var cachedCommands: [UIKeyCommand]?
  private var keyMonitor: T3JumpModifierMonitor?
  private var jumpModifierReported = false

  private init() {}

  func configure(shortcuts: [HardwareShortcut], onCommand: (any Callback<(String), Void>)?) {
    self.listener = onCommand
    self.shortcuts = shortcuts
    self.cachedCommands = nil
    installKeyMonitor()
  }

  /// Reports every key but a modifier while the settings page records a shortcut.
  func record(onKey: (any Callback<(HardwareKeyPress), Void>)?) {
    keyListener = onKey
    installKeyMonitor()
    keyMonitor?.onKey =
      onKey == nil
      ? nil
      : { key in MainActor.assumeIsolated { T3HardwareKeyboardManager.shared.recordKey(key) } }
  }

  private func installKeyMonitor() {
    guard keyMonitor == nil else { return }
    keyMonitor = T3JumpModifierMonitor { held in
      MainActor.assumeIsolated { T3HardwareKeyboardManager.shared.jumpModifierChanged(held) }
    }
  }

  private func recordKey(_ key: UIKey) {
    guard let name = T3JumpModifierMonitor.name(of: key) else { return }
    let flags = key.modifierFlags
    keyListener?.callAndForget(
      HardwareKeyPress(
        key: name, mod: flags.contains(.command), ctrl: flags.contains(.control),
        shift: flags.contains(.shift), alt: flags.contains(.alternate)))
  }

  public func keyCommands() -> [UIKeyCommand]? {
    guard listener != nil, !shortcuts.isEmpty else { return nil }
    if let cachedCommands { return cachedCommands }
    let commands = shortcuts.map { shortcut in
      let command = UIKeyCommand(
        title: shortcut.title,
        image: nil,
        action: Self.commandSelector,
        input: Self.input(for: shortcut.key),
        modifierFlags: Self.modifiers(of: shortcut),
        propertyList: shortcut.command)
      command.discoverabilityTitle = shortcut.title
      command.wantsPriorityOverSystemBehavior = true
      return command
    }
    cachedCommands = commands
    return commands
  }

  private static func input(for key: String) -> String {
    switch key {
    case "arrowup": return UIKeyCommand.inputUpArrow
    case "arrowdown": return UIKeyCommand.inputDownArrow
    case "arrowleft": return UIKeyCommand.inputLeftArrow
    case "arrowright": return UIKeyCommand.inputRightArrow
    case "escape": return UIKeyCommand.inputEscape
    case "enter": return "\r"
    default: return key
    }
  }

  private static func modifiers(of shortcut: HardwareShortcut) -> UIKeyModifierFlags {
    var flags: UIKeyModifierFlags = []
    if shortcut.mod { flags.insert(.command) }
    if shortcut.ctrl { flags.insert(.control) }
    if shortcut.shift { flags.insert(.shift) }
    if shortcut.alt { flags.insert(.alternate) }
    return flags
  }

  private func isEnabled(_ id: String) -> Bool {
    shortcuts.contains { $0.command == id }
  }

  public func canPerform(sender: Any?) -> Bool {
    guard listener != nil, let command = sender as? UIKeyCommand,
      let id = command.propertyList as? String, isEnabled(id)
    else { return false }
    if id == "commandPalette" || id == "paletteNext" || id == "palettePrevious"
      || id == "paletteSubmit" || id == "paletteDismiss",
      let input = activeFirstResponder() as? UITextInput,
      input.markedTextRange != nil
    {
      return false
    }
    return true
  }

  public func handle(_ command: UIKeyCommand) {
    guard let id = command.propertyList as? String, isEnabled(id) else { return }
    listener?.callAndForget(id)
  }

  private func jumpModifierChanged(_ held: Bool) {
    if held, !isEnabled("thread.jump.1") { return }
    if held == jumpModifierReported { return }
    jumpModifierReported = held
    listener?.callAndForget(held ? "threadJumpHold" : "threadJumpRelease")
  }

  private func activeFirstResponder() -> UIResponder? {
    let window = UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .flatMap(\.windows)
      .first(where: \.isKeyWindow)
    return window?.t3FirstResponder
  }
}

private extension UIView {
  var t3FirstResponder: UIResponder? {
    if isFirstResponder { return self }
    for subview in subviews {
      if let responder = subview.t3FirstResponder { return responder }
    }
    return nil
  }
}

/// Reports ⌘ held on its own. It reads every key press in `UIApplication.sendEvent`, because a
/// focused text field takes presses before any responder of ours would see them.
final class T3JumpModifierMonitor {
  private static let monitors = NSHashTable<T3JumpModifierMonitor>.weakObjects()
  private static let digitKeys: Set<UIKeyboardHIDUsage> = [
    .keyboard1, .keyboard2, .keyboard3, .keyboard4, .keyboard5, .keyboard6, .keyboard7,
    .keyboard8, .keyboard9,
  ]
  private static let installSendEventHook: Void = {
    guard
      let original = class_getInstanceMethod(
        UIApplication.self, #selector(UIApplication.sendEvent(_:))),
      let hook = class_getInstanceMethod(
        UIApplication.self, #selector(UIApplication.t3JumpModifierSendEvent(_:)))
    else { return }
    method_exchangeImplementations(original, hook)
  }()

  private let onChange: (Bool) -> Void
  /// Set while the settings page records a shortcut; gets every key but a modifier.
  var onKey: ((UIKey) -> Void)?
  private var held = false
  private var observer: NSObjectProtocol?

  init(onChange: @escaping (Bool) -> Void) {
    self.onChange = onChange
    _ = T3JumpModifierMonitor.installSendEventHook
    T3JumpModifierMonitor.monitors.add(self)
    // A release while another app is in front never arrives.
    observer = NotificationCenter.default.addObserver(
      forName: UIApplication.willResignActiveNotification, object: nil, queue: .main
    ) { [weak self] _ in
      self?.set(false)
    }
  }

  deinit {
    if let observer { NotificationCenter.default.removeObserver(observer) }
  }

  fileprivate static func observe(_ event: UIPressesEvent) {
    for monitor in monitors.allObjects { monitor.observe(event) }
  }

  /// The key's name in a saved shortcut, or nil for a modifier and keys with no character.
  static func name(of key: UIKey) -> String? {
    switch key.keyCode {
    case .keyboardUpArrow: return "arrowup"
    case .keyboardDownArrow: return "arrowdown"
    case .keyboardLeftArrow: return "arrowleft"
    case .keyboardRightArrow: return "arrowright"
    case .keyboardEscape: return "escape"
    case .keyboardReturnOrEnter, .keypadEnter: return "enter"
    case .keyboardTab: return "tab"
    case .keyboardDeleteOrBackspace: return "backspace"
    default:
      let character = key.charactersIgnoringModifiers.lowercased()
      return character.count == 1 ? character : nil
    }
  }

  private func observe(_ event: UIPressesEvent) {
    for press in event.allPresses {
      guard let key = press.key else { continue }
      let isCommand = key.keyCode == .keyboardLeftGUI || key.keyCode == .keyboardRightGUI
      if press.phase == .began { onKey?(key) }
      switch press.phase {
      case .began:
        if isCommand {
          set(key.modifierFlags.subtracting([.command, .alphaShift, .numericPad]).isEmpty)
        } else if !T3JumpModifierMonitor.digitKeys.contains(key.keyCode) {
          // Any key but a digit makes this another shortcut; a digit keeps the hints up.
          set(false)
        }
      case .ended, .cancelled:
        if isCommand { set(false) }
      default:
        break
      }
    }
  }

  private func set(_ next: Bool) {
    guard held != next else { return }
    held = next
    onChange(next)
  }
}

extension UIApplication {
  /// Swapped with `sendEvent(_:)`, so this call runs the original.
  @objc fileprivate func t3JumpModifierSendEvent(_ event: UIEvent) {
    t3JumpModifierSendEvent(event)
    if let presses = event as? UIPressesEvent { T3JumpModifierMonitor.observe(presses) }
  }
}
