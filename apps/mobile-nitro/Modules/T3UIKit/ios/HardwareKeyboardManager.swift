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

  private init() {}

  func configure(enabledCommands: [String], onCommand: (any Callback<(String), Void>)?) {
    let next = Set(enabledCommands)
    self.listener = onCommand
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
    listener?.callAndForget(id)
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
