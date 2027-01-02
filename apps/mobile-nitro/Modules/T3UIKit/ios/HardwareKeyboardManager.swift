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

  private var enabledCommands = Set<String>()
  private var listener: (any Callback<(String), Void>)?
  private var cachedCommands: [UIKeyCommand]?
  private var jumpModifierMonitor: T3JumpModifierMonitor?
  private var jumpModifierReported = false

  private init() {}

  func configure(enabledCommands: [String], onCommand: (any Callback<(String), Void>)?) {
    let next = Set(enabledCommands)
    self.listener = onCommand
    if jumpModifierMonitor == nil {
      jumpModifierMonitor = T3JumpModifierMonitor { held in
        MainActor.assumeIsolated { T3HardwareKeyboardManager.shared.jumpModifierChanged(held) }
      }
    }
    if next != self.enabledCommands {
      self.enabledCommands = next
      self.cachedCommands = nil
    }
  }

  public func keyCommands() -> [UIKeyCommand]? {
    guard listener != nil, !enabledCommands.isEmpty else { return nil }
    if let cachedCommands { return cachedCommands }
    var commands: [UIKeyCommand] = []
    let add = { (id: String, input: String, modifiers: UIKeyModifierFlags, title: String) in
      guard self.enabledCommands.contains(id) else { return }
      let command = UIKeyCommand(
        title: title,
        image: nil,
        action: Self.commandSelector,
        input: input,
        modifierFlags: modifiers,
        propertyList: id)
      command.discoverabilityTitle = title
      command.wantsPriorityOverSystemBehavior = true
      commands.append(command)
    }

    add("commandPalette", "k", .command, "Command Palette")
    add("newTask", "n", .command, "New Thread")
    add("focusSearch", "f", .command, "Find")
    add("paletteNext", UIKeyCommand.inputDownArrow, [], "Next Result")
    add("palettePrevious", UIKeyCommand.inputUpArrow, [], "Previous Result")
    add("paletteSubmit", "\r", [], "Select Result")
    add("paletteDismiss", UIKeyCommand.inputEscape, [], "Close Command Palette")
    add("back", "[", .command, "Back")
    add("files", "f", [.command, .shift], "Open Files")
    add("terminal", "t", [.command, .shift], "Open Terminal")
    add("review", "r", [.command, .shift], "Open Review")
    add("copyThreadReference", "c", [.command, .shift], "Copy PR Link or Thread")
    add("toggleSidebar", "\\", .command, "Toggle Sidebar")
    add("toggleInspector", "i", [.command, .alternate], "Toggle Inspector")
    add("cycleHost", "h", [.command, .shift], "Next Machine")
    add("arrangeThreads", "o", [.command, .alternate], "Arrange Threads")
    for index in 1...9 {
      add("thread.jump.\(index)", String(index), .command, "Go to Thread \(index)")
    }

    cachedCommands = commands
    return commands
  }

  public func canPerform(sender: Any?) -> Bool {
    guard listener != nil, let command = sender as? UIKeyCommand,
      let id = command.propertyList as? String, enabledCommands.contains(id)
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
    guard let id = command.propertyList as? String, enabledCommands.contains(id) else { return }
    if id == "commandPalette", !enabledCommands.contains("paletteDismiss") {
      if let window = keyWindow() {
        T3OpeningPaletteKeys.shared.hold(in: window, over: window.t3FirstResponder)
      }
    } else if id == "commandPalette" || id == "paletteDismiss" {
      T3OpeningPaletteKeys.shared.giveBack()
    }
    listener?.callAndForget(id)
  }

  private func jumpModifierChanged(_ held: Bool) {
    if held, !enabledCommands.contains("thread.jump.1") { return }
    if held == jumpModifierReported { return }
    jumpModifierReported = held
    listener?.callAndForget(held ? "threadJumpHold" : "threadJumpRelease")
  }

  private func activeFirstResponder() -> UIResponder? { keyWindow()?.t3FirstResponder }

  private func keyWindow() -> UIWindow? {
    UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .flatMap(\.windows)
      .first(where: \.isKeyWindow)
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

  private func observe(_ event: UIPressesEvent) {
    for press in event.allPresses {
      guard let key = press.key else { continue }
      let isCommand = key.keyCode == .keyboardLeftGUI || key.keyCode == .keyboardRightGUI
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

/// The palette opens some frames before its field can take focus. Keys pressed in that gap would
/// reach the field behind the palette or nothing, so a hidden field takes them and the next field
/// to gain focus receives its text.
@MainActor
final class T3OpeningPaletteKeys: NSObject {
  static let shared = T3OpeningPaletteKeys()
  private let holder = UITextField()
  private weak var previous: UIResponder?
  private var holding = false

  private override init() {
    super.init()
    // An empty input view keeps the software keyboard away.
    holder.inputView = UIView()
    holder.alpha = 0
    holder.accessibilityElementsHidden = true
    holder.autocapitalizationType = .none
    holder.autocorrectionType = .no
    for name in [
      UITextField.textDidBeginEditingNotification, UITextView.textDidBeginEditingNotification,
    ] {
      NotificationCenter.default.addObserver(
        self, selector: #selector(fieldFocused(_:)), name: name, object: nil)
    }
  }

  func hold(in host: UIView, over focused: UIResponder?) {
    guard !holding else { return }
    previous = focused === holder ? nil : focused
    holder.text = ""
    host.addSubview(holder)
    holding = true
    holder.becomeFirstResponder()
    // A palette that never opens must not keep the keyboard.
    NSObject.cancelPreviousPerformRequests(withTarget: self)
    perform(#selector(giveBack), with: nil, afterDelay: 2)
  }

  /// Gives focus back to what had it before the palette.
  @objc func giveBack() {
    holding = false
    guard holder.isFirstResponder else { return }
    if previous?.becomeFirstResponder() != true { holder.resignFirstResponder() }
  }

  @objc private func fieldFocused(_ notification: Notification) {
    guard let field = notification.object as? UIView & UITextInput else { return }
    if field === holder {
      // UIKit restores the field that was focused when the palette opened, once it closes.
      if !holding { perform(#selector(giveBack), with: nil, afterDelay: 0) }
      return
    }
    guard holding else { return }
    holding = false
    let text = holder.text ?? ""
    // The field accepts text once it has finished becoming first responder.
    if !text.isEmpty { DispatchQueue.main.async { field.insertText(text) } }
  }
}

extension UIApplication {
  /// Swapped with `sendEvent(_:)`, so this call runs the original.
  @objc fileprivate func t3JumpModifierSendEvent(_ event: UIEvent) {
    t3JumpModifierSendEvent(event)
    if let presses = event as? UIPressesEvent { T3JumpModifierMonitor.observe(presses) }
  }
}
