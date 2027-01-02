import ExpoModulesCore
import UIKit

public final class T3KeyboardCommandsModule: Module {
  public func definition() -> ModuleDefinition {
    Name("T3KeyboardCommands")

    View(T3KeyboardCommandsView.self) {
      Prop("enabledCommands") { (view: T3KeyboardCommandsView, commands: [String]) in
        view.setEnabledCommands(commands)
      }
      Events("onCommand")
    }
  }
}

public final class T3KeyboardCommandsView: ExpoView {
  let onCommand = EventDispatcher()
  private var enabledCommands = Set<String>()
  private let shortcutInputView = UIView(frame: .zero)
  private var jumpModifierMonitor: T3JumpModifierMonitor?
  private var jumpModifierReported = false

  public override var canBecomeFirstResponder: Bool { true }

  // This responder handles hardware shortcuts, so reclaiming it must not show a software keyboard.
  public override var inputView: UIView? { shortcutInputView }

  public override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    if action == #selector(openCommandPalette) || action == #selector(paletteNext) || action == #selector(palettePrevious) || action == #selector(paletteDismiss),
       let input = window?.t3FirstResponder as? UITextInput,
       input.markedTextRange != nil {
      return false
    }
    return super.canPerformAction(action, withSender: sender)
  }

  public override var keyCommands: [UIKeyCommand]? {
    let isPad = UIDevice.current.userInterfaceIdiom == .pad
    var commands = [
      enabledCommand("newTask", input: "n", modifiers: .command, action: #selector(newTask), title: "New Task"),
      enabledCommand("focusSearch", input: "f", modifiers: .command, action: #selector(focusSearch), title: "Find"),
      isPad
        ? enabledCommand("commandPalette", input: "k", modifiers: .command, action: #selector(openCommandPalette), title: "Command Palette")
        : enabledCommand("focusSearch", input: "k", modifiers: .command, action: #selector(focusSearch), title: "Focus Search"),
      enabledCommand("paletteNext", input: UIKeyCommand.inputDownArrow, modifiers: [], action: #selector(paletteNext), title: "Next Result"),
      enabledCommand("palettePrevious", input: UIKeyCommand.inputUpArrow, modifiers: [], action: #selector(palettePrevious), title: "Previous Result"),
      enabledCommand("paletteDismiss", input: UIKeyCommand.inputEscape, modifiers: [], action: #selector(paletteDismiss), title: "Close Command Palette"),
      enabledCommand("back", input: "[", modifiers: .command, action: #selector(goBack), title: "Back"),
      enabledCommand("files", input: "f", modifiers: [.command, .shift], action: #selector(openFiles), title: "Open Files"),
      enabledCommand("terminal", input: "t", modifiers: [.command, .shift], action: #selector(openTerminal), title: "Open Terminal"),
      enabledCommand("review", input: "r", modifiers: [.command, .shift], action: #selector(openReview), title: "Open Review"),
      enabledCommand(
        "copyThreadReference",
        input: "c",
        modifiers: [.command, .shift],
        action: #selector(copyThreadReference),
        title: "Copy PR Link or Thread"
      ),
      enabledCommand("toggleSidebar", input: "\\", modifiers: .command, action: #selector(handleToggleSidebar), title: "Toggle Sidebar"),
      enabledCommand("cycleHost", input: "h", modifiers: [.command, .shift], action: #selector(cycleHost), title: "Next Machine"),
      enabledCommand("arrangeThreads", input: "o", modifiers: [.command, .alternate], action: #selector(arrangeThreads), title: "Arrange Threads"),
    ].compactMap { $0 }
    if isPad {
      commands += (1...9).compactMap { index in
        enabledCommand(
          "thread.jump.\(index)",
          input: String(index),
          modifiers: .command,
          action: #selector(jumpToThread(_:)),
          title: "Go to Thread \(index)"
        )
      }
    }
    return commands
  }

  func setEnabledCommands(_ commands: [String]) {
    enabledCommands = Set(commands)
    // Only the palette and thread selection enable Escape, so an iPhone rarely needs the hook.
    if enabledCommands.contains("paletteDismiss") { _ = T3JumpModifierMonitor.installSendEventHook }
    if isFirstResponder {
      resignFirstResponder()
    }
    reclaimFirstResponderIfAvailable()
  }

  private func enabledCommand(
    _ identifier: String,
    input: String,
    modifiers: UIKeyModifierFlags,
    action: Selector,
    title: String
  ) -> UIKeyCommand? {
    guard enabledCommands.contains(identifier) else { return nil }
    return command(input, modifiers: modifiers, action: action, title: title)
  }

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    if UIDevice.current.userInterfaceIdiom == .pad {
      jumpModifierMonitor = T3JumpModifierMonitor { [weak self] held in
        self?.jumpModifierChanged(held)
      }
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

  private func command(
    _ input: String,
    modifiers: UIKeyModifierFlags,
    action: Selector,
    title: String
  ) -> UIKeyCommand {
    let command = UIKeyCommand(input: input, modifierFlags: modifiers, action: action)
    command.discoverabilityTitle = title
    command.wantsPriorityOverSystemBehavior = true
    return command
  }

  @objc private func newTask() { emit("newTask") }
  @objc private func openCommandPalette() { emit("commandPalette") }
  @objc private func paletteNext() { emit("paletteNext") }
  @objc private func palettePrevious() { emit("palettePrevious") }
  @objc private func paletteDismiss() {
    if !T3EscapePress.isRepeating { emit("paletteDismiss") }
  }
  @objc private func jumpToThread(_ sender: UIKeyCommand) {
    guard let input = sender.input else { return }
    emit("thread.jump.\(input)")
  }
  @objc private func focusSearch() { emit("focusSearch") }
  @objc private func goBack() { emit("back") }
  @objc private func openFiles() { emit("files") }
  @objc private func openTerminal() { emit("terminal") }
  @objc private func openReview() { emit("review") }
  @objc private func copyThreadReference() { emit("copyThreadReference") }
  @objc private func handleToggleSidebar() { emit("toggleSidebar") }
  @objc private func cycleHost() { emit("cycleHost") }
  @objc private func arrangeThreads() { emit("arrangeThreads") }

  private func jumpModifierChanged(_ held: Bool) {
    if held, !enabledCommands.contains("thread.jump.1") { return }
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

/// Tells an Escape command of a held key from a fresh one. `UIKeyCommand` repeats while a key is
/// held, so holding Escape to close any overlay would also dismiss the thread selection behind it.
@MainActor
private enum T3EscapePress {
  private static var beganAt: TimeInterval?

  static func observe(_ event: UIPressesEvent) {
    for press in event.allPresses where press.key?.keyCode == .keyboardEscape {
      switch press.phase {
      case .began: beganAt = ProcessInfo.processInfo.systemUptime
      case .ended: beganAt = nil
      default: break
      }
    }
  }

  /// A press sends its own command at once; repeats start only after the system's longer delay.
  static var isRepeating: Bool {
    guard let beganAt else { return false }
    return ProcessInfo.processInfo.systemUptime - beganAt > 0.15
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
  fileprivate static let installSendEventHook: Void = {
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

extension UIApplication {
  /// Swapped with `sendEvent(_:)`, so this call runs the original.
  @objc fileprivate func t3JumpModifierSendEvent(_ event: UIEvent) {
    // Before the original call, which already runs the press's own key command.
    if let presses = event as? UIPressesEvent { T3EscapePress.observe(presses) }
    t3JumpModifierSendEvent(event)
    if let presses = event as? UIPressesEvent { T3JumpModifierMonitor.observe(presses) }
  }
}
