import ExpoModulesCore
import UIKit

public final class T3KeyboardCommandsModule: Module {
  public func definition() -> ModuleDefinition {
    Name("T3KeyboardCommands")

    View(T3KeyboardCommandsView.self) {
      Prop("shortcuts") { (view: T3KeyboardCommandsView, shortcuts: [T3KeyboardShortcut]) in
        view.setShortcuts(shortcuts)
      }
      Prop("recording") { (view: T3KeyboardCommandsView, recording: Bool) in
        view.recording = recording
      }
      Events("onCommand", "onRecordKey")
    }
  }
}

/// One of the app's enabled shortcuts; `mod` is Command.
struct T3KeyboardShortcut: Record {
  @Field var command = ""
  @Field var title = ""
  @Field var key = ""
  @Field var mod = false
  @Field var ctrl = false
  @Field var shift = false
  @Field var alt = false

  var input: String {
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

  var modifiers: UIKeyModifierFlags {
    var flags: UIKeyModifierFlags = []
    if mod { flags.insert(.command) }
    if ctrl { flags.insert(.control) }
    if shift { flags.insert(.shift) }
    if alt { flags.insert(.alternate) }
    return flags
  }
}

public final class T3KeyboardCommandsView: ExpoView {
  let onCommand = EventDispatcher()
  let onRecordKey = EventDispatcher()
  private var shortcuts: [T3KeyboardShortcut] = []
  private var shortcutCommands: [UIKeyCommand] = []
  /// Reports the next keys to JS, which has cleared the shortcuts meanwhile.
  var recording = false {
    didSet { keyMonitor?.onKey = recording ? { [weak self] key in self?.recordKey(key) } : nil }
  }
  private let shortcutInputView = UIView(frame: .zero)
  private var keyMonitor: T3JumpModifierMonitor?
  private var jumpModifierReported = false

  public override var canBecomeFirstResponder: Bool { true }

  // This responder handles hardware shortcuts, so reclaiming it must not show a software keyboard.
  public override var inputView: UIView? { shortcutInputView }

  public override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    if action == #selector(runShortcut(_:)),
       let id = (sender as? UIKeyCommand)?.propertyList as? String, id.contains("palette") || id == "commandPalette",
       let input = window?.t3FirstResponder as? UITextInput,
       input.markedTextRange != nil {
      return false
    }
    return super.canPerformAction(action, withSender: sender)
  }

  public override var keyCommands: [UIKeyCommand]? { shortcutCommands }

  func setShortcuts(_ next: [T3KeyboardShortcut]) {
    shortcuts = next
    shortcutCommands = next.map { shortcut in
      let command = UIKeyCommand(
        title: shortcut.title,
        image: nil,
        action: #selector(runShortcut(_:)),
        input: shortcut.input,
        modifierFlags: shortcut.modifiers,
        propertyList: shortcut.command
      )
      command.discoverabilityTitle = shortcut.title
      command.wantsPriorityOverSystemBehavior = true
      return command
    }
    if isFirstResponder {
      resignFirstResponder()
    }
    reclaimFirstResponderIfAvailable()
  }

  @objc private func runShortcut(_ sender: UIKeyCommand) {
    guard let command = sender.propertyList as? String else { return }
    emit(command)
  }

  private func recordKey(_ key: UIKey) {
    guard let name = T3JumpModifierMonitor.name(of: key) else { return }
    let flags = key.modifierFlags
    onRecordKey([
      "key": name,
      "mod": flags.contains(.command),
      "ctrl": flags.contains(.control),
      "shift": flags.contains(.shift),
      "alt": flags.contains(.alternate),
    ])
  }

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    keyMonitor = T3JumpModifierMonitor { [weak self] held in
      self?.jumpModifierChanged(held)
    }
    inputAssistantItem.leadingBarButtonGroups = []
    inputAssistantItem.trailingBarButtonGroups = []
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(reclaimFirstResponderIfAvailable),
      name: UITextView.textDidEndEditingNotification,
      object: nil
    )
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(reclaimFirstResponderIfAvailable),
      name: UITextField.textDidEndEditingNotification,
      object: nil
    )
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(reclaimFirstResponderIfAvailable),
      name: UIApplication.didBecomeActiveNotification,
      object: nil
    )
  }

  deinit {
    NotificationCenter.default.removeObserver(self)
  }

  public override func didMoveToWindow() {
    super.didMoveToWindow()
    reclaimFirstResponderIfAvailable()
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    reclaimFirstResponderIfAvailable()
  }

  private func jumpModifierChanged(_ held: Bool) {
    if held, !shortcuts.contains(where: { $0.command == "thread.jump.1" }) { return }
    if held == jumpModifierReported { return }
    jumpModifierReported = held
    emit(held ? "threadJumpHold" : "threadJumpRelease")
  }

  private func emit(_ command: String) {
    onCommand(["command": command])
  }

  @objc private func reclaimFirstResponderIfAvailable() {
    DispatchQueue.main.async { [weak self] in
      guard let self, self.window?.t3FirstResponder == nil else { return }
      self.becomeFirstResponder()
    }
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
