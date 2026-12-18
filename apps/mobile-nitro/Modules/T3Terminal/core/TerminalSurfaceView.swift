internal import Foundation
public import UIKit

// apps/mobile's T3TerminalView (modules/t3-terminal/ios), off Expo: a plain UIView whose events
// are closures, fed only by streamed output (no initialBuffer prop), that keeps its own grid above
// the keyboard and owns the keyboard accessory bar.

/// While a text field is first responder, iPadOS may consume presses before pressesBegan.
/// Priority UIKeyCommands capture terminal shortcuts before the text-input system handles them.
private enum TerminalHardwareKeyEncoder {
  private static let controlInputs = "abcdefghijklmnopqrstuvwxyz@[\\]^_-? "

  static func makeKeyCommands(action: Selector) -> [UIKeyCommand] {
    var commands: [UIKeyCommand] = []

    let specialInputs = [
      UIKeyCommand.inputEscape,
      UIKeyCommand.inputUpArrow,
      UIKeyCommand.inputDownArrow,
      UIKeyCommand.inputLeftArrow,
      UIKeyCommand.inputRightArrow,
      "\t",
    ]
    for input in specialInputs {
      commands.append(makeCommand(input: input, modifierFlags: [], action: action))
    }
    commands.append(makeCommand(input: "\t", modifierFlags: .shift, action: action))

    for character in controlInputs {
      commands.append(makeCommand(input: String(character), modifierFlags: .control, action: action))
      commands.append(
        makeCommand(input: String(character), modifierFlags: [.control, .shift], action: action)
      )
    }

    return commands
  }

  private static func makeCommand(
    input: String,
    modifierFlags: UIKeyModifierFlags,
    action: Selector
  ) -> UIKeyCommand {
    let command = UIKeyCommand(input: input, modifierFlags: modifierFlags, action: action)
    command.wantsPriorityOverSystemBehavior = true
    return command
  }

  static func sequence(input: String, modifiers: UIKeyModifierFlags) -> String? {
    switch input {
    case UIKeyCommand.inputEscape:
      return "\u{1B}"
    case UIKeyCommand.inputUpArrow:
      return "\u{1B}[A"
    case UIKeyCommand.inputDownArrow:
      return "\u{1B}[B"
    case UIKeyCommand.inputRightArrow:
      return "\u{1B}[C"
    case UIKeyCommand.inputLeftArrow:
      return "\u{1B}[D"
    case "\t":
      return modifiers.contains(.shift) ? "\u{1B}[Z" : "\t"
    default:
      break
    }

    guard modifiers.contains(.control) else { return nil }
    guard let scalar = input.lowercased().unicodeScalars.first else { return nil }
    return controlSequence(for: scalar)
  }

  private static func controlSequence(for scalar: Unicode.Scalar) -> String? {
    switch scalar {
    case "a"..."z":
      return UnicodeScalar(scalar.value - 96).map(String.init)
    case " ", "@":
      return "\u{00}"
    case "[":
      return "\u{1B}"
    case "\\":
      return "\u{1C}"
    case "]":
      return "\u{1D}"
    case "^":
      return "\u{1E}"
    case "_", "-":
      return "\u{1F}"
    case "?":
      return "\u{7F}"
    default:
      return nil
    }
  }
}

private enum TerminalInputSequence {
  /// Terminal Enter is carriage return. Sending line feed instead is Ctrl+J,
  /// which raw-mode TUIs may interpret as the literal J key.
  static let carriageReturn = "\r"

  static func normalizingReturn(_ input: String) -> String {
    switch input {
    case "\n", "\r\n":
      return carriageReturn
    default:
      return input
    }
  }
}

private final class TerminalInputField: UITextField {
  var onDeleteBackward: (() -> Void)?
  var onInsert: ((String) -> Void)?
  var onPaste: (() -> Void)?

  private static let hardwareKeyCommands = TerminalHardwareKeyEncoder.makeKeyCommands(
    action: #selector(handleHardwareKeyCommand(_:))
  )

  // While an IME composes, arrows, Tab and Escape pick or cancel candidates instead.
  override var keyCommands: [UIKeyCommand]? {
    markedTextRange == nil ? Self.hardwareKeyCommands : nil
  }

  override func deleteBackward() {
    // With retained text after the caret, deleting the sentinel would make the diff erase the
    // character before that text; with nothing before the caret, Backspace does nothing.
    if markedTextRange == nil, let selection = selectedTextRange, selection.isEmpty,
      text?.hasPrefix(TerminalSurfaceView.inputSentinel) == true,
      offset(from: beginningOfDocument, to: selection.start) == 1,
      offset(from: selection.start, to: endOfDocument) > 0 {
      return
    }
    // Backspace edits marked or committed field text first; the field diff sends that DEL.
    if markedTextRange == nil, !hasText {
      onDeleteBackward?()
    }
    super.deleteBackward()
  }

  // System pastes must bypass typed input to preserve paste encoding and chunking.
  override func paste(_ sender: Any?) {
    // Commit an in-progress composition first so it reaches the PTY ahead of the paste.
    if markedTextRange != nil {
      unmarkText()
      sendActions(for: .editingChanged)
    }
    onPaste?()
  }

  @objc
  private func handleHardwareKeyCommand(_ command: UIKeyCommand) {
    guard let input = command.input else { return }
    guard let sequence = TerminalHardwareKeyEncoder.sequence(
      input: input,
      modifiers: command.modifierFlags
    ) else { return }
    onInsert?(sequence)
  }
}

private enum TerminalAppearanceScheme: String {
  case light
  case dark

  init(value: String) {
    self = TerminalAppearanceScheme(rawValue: value) ?? .dark
  }

  var interfaceStyle: UIUserInterfaceStyle {
    self == .light ? .light : .dark
  }
}

extension UIColor {
  convenience init(terminalHex hexString: String) {
    let sanitized = hexString.replacingOccurrences(of: "#", with: "")
    let value = Int(sanitized.prefix(6), radix: 16) ?? 0
    self.init(
      red: CGFloat((value >> 16) & 0xFF) / 255,
      green: CGFloat((value >> 8) & 0xFF) / 255,
      blue: CGFloat(value & 0xFF) / 255,
      alpha: 1
    )
  }
}

public final class TerminalSurfaceView: UIView, UITextFieldDelegate, UIEditMenuInteractionDelegate {
  private static let minimumVerticalScrollStepPoints: CGFloat = 18
  private static let verticalScrollStepMultiplier: CGFloat = 1.15

  private let terminalViewport = VTTerminalViewport()
  private let inputField = TerminalInputField()
  private let accessoryBar = TerminalAccessoryBar()
  private let focusTapGesture = UITapGestureRecognizer()
  private let scrollPanGesture = UIPanGestureRecognizer()
  private let discreteScrollGesture = UIPanGestureRecognizer()
  private let editMenuGesture = UILongPressGestureRecognizer()
  private lazy var editMenuInteraction = UIEditMenuInteraction(delegate: self)
  private var lastViewportSize: CGSize = .zero
  private var lastContentScale: CGFloat = 0
  private var lastReportedGrid: (cols: Int, rows: Int)?
  private var streamedOutput: TerminalOutputBuffer?
  private var pendingVerticalScrollPoints: CGFloat = 0
  private var menuText: String?
  // The keyboard stops repeating a held delete once nothing precedes the caret, so the field
  // always starts with this invisible character; deleting it sends DEL and puts it back.
  fileprivate static let inputSentinel = "\u{200B}"
  private var sentInput = ""
  private var surfaceCreationFailed = false
  private var appearance = TerminalAppearanceScheme.dark
  private var backgroundColorValue = UIColor(terminalHex: "#24292e")
  private var foregroundColorHex = "#d1d5da"

  public var onInput: ((String) -> Void)?
  public var onResize: ((Int, Int) -> Void)?
  public var onCapture: ((String) -> Void)?
  public var onPaste: ((String) -> Void)?
  public var onAccessoryAction: ((String) -> Void)? {
    get { accessoryBar.onAction }
    set { accessoryBar.onAction = newValue }
  }

  public var captureRequest: Double = 0 {
    didSet {
      guard captureRequest > 0, captureRequest != oldValue else { return }
      let text = readViewportText() ?? ""
      // Android joins snapshot rows with "\n" and trims each row's trailing whitespace, so do
      // the same here: identical terminal content must capture identically on both platforms.
      let normalized = text.split(separator: "\n", omittingEmptySubsequences: false)
        .map { row -> String in
          var line = String(row)
          // Kotlin's trimEnd only strips ASCII whitespace; match it exactly.
          while let last = line.last, last.isASCII && last.isWhitespace { line.removeLast() }
          return line
        }
        .joined(separator: "\n")
      onCapture?(normalized)
    }
  }

  public var terminalKey: String = "" {
    didSet {
      accessibilityIdentifier = "t3-terminal-\(terminalKey)"
      if oldValue != terminalKey {
        streamedOutput = nil
        resetSurface()
      }
    }
  }

  // The PTY grid shared by every attached client, or empty before the server reports one.
  // The surface draws this grid so its wrapping and cursor match the PTY; the view's own
  // fit still goes out through onResize.
  public var sharedGrid: [Int] = [] {
    didSet {
      guard oldValue != sharedGrid else { return }
      resizeSurface()
    }
  }

  public var fontSize: CGFloat = 10 {
    didSet {
      guard oldValue != fontSize else { return }
      inputField.font = terminalMonoFont(family: fontFamily, size: max(fontSize, 13))
      applyConfigInPlace()
    }
  }

  /// `ui-monospace` selects the system monospace font.
  public var fontFamily: String = "ui-monospace" {
    didSet {
      guard oldValue != fontFamily else { return }
      inputField.font = terminalMonoFont(family: fontFamily, size: max(fontSize, 13))
      applyConfigInPlace()
    }
  }

  public var focusRequest: Double = 0 {
    didSet {
      guard oldValue != focusRequest else { return }
      DispatchQueue.main.async { [weak self] in
        self?.requestKeyboardFocus()
      }
    }
  }

  public var readOnly = false {
    didSet {
      if readOnly {
        inputField.resignFirstResponder()
      }
    }
  }

  public var autoFocus = true {
    didSet {
      guard oldValue != autoFocus else { return }
      if autoFocus {
        requestKeyboardFocus()
      } else {
        inputField.resignFirstResponder()
      }
    }
  }

  public var appearanceScheme: String = TerminalAppearanceScheme.dark.rawValue {
    didSet {
      guard oldValue != appearanceScheme else { return }
      appearance = TerminalAppearanceScheme(value: appearanceScheme)
      accessoryBar.overrideUserInterfaceStyle = appearance.interfaceStyle
    }
  }

  public var themeConfig: String = "" {
    didSet {
      guard oldValue != themeConfig else { return }
      applyConfigInPlace()
    }
  }

  public var backgroundColorHex: String = "#24292e" {
    didSet {
      backgroundColorValue = UIColor(terminalHex: backgroundColorHex)
      applyTheme()
    }
  }

  /// The accessory bar's buttons as JSON; empty takes the bar off the keyboard.
  public var accessoryJson: String = "" {
    didSet {
      guard oldValue != accessoryJson else { return }
      let items = TerminalAccessoryBar.decode(accessoryJson)
      accessoryBar.update(items: items)
      let next: UIView? = items.isEmpty ? nil : accessoryBar
      guard inputField.inputAccessoryView !== next else { return }
      inputField.inputAccessoryView = next
      if inputField.isFirstResponder { inputField.reloadInputViews() }
    }
  }

  public init() {
    super.init(frame: .zero)
    terminalViewport.onReply = { [weak self] reply in
      self?.emitInput(reply, fromUser: false)
    }

    applyTheme()
    clipsToBounds = true
    // The real scale arrives with the window; layoutSubviews corrects it.
    contentScaleFactor = traitCollection.displayScale
    accessoryBar.overrideUserInterfaceStyle = appearance.interfaceStyle

    terminalViewport.clipsToBounds = true
    terminalViewport.contentScaleFactor = contentScaleFactor
    terminalViewport.translatesAutoresizingMaskIntoConstraints = false
    terminalViewport.isUserInteractionEnabled = true

    inputField.delegate = self
    inputField.backgroundColor = UIColor.clear
    inputField.textColor = UIColor.clear
    inputField.tintColor = UIColor.clear
    inputField.font = terminalMonoFont(family: fontFamily, size: max(fontSize, 13))
    inputField.placeholder = ""
    inputField.autocorrectionType = .no
    inputField.autocapitalizationType = .none
    inputField.spellCheckingType = .no
    inputField.smartDashesType = .no
    inputField.smartQuotesType = .no
    inputField.smartInsertDeleteType = .no
    inputField.returnKeyType = .send
    inputField.keyboardType = .default
    inputField.enablesReturnKeyAutomatically = false
    inputField.translatesAutoresizingMaskIntoConstraints = false
    inputField.alpha = 0.02
    inputField.isAccessibilityElement = false
    inputField.accessibilityElementsHidden = true
    inputField.addTarget(self, action: #selector(handleInputEditingDidBegin), for: .editingDidBegin)
    inputField.addTarget(self, action: #selector(handleInputEditingChanged), for: .editingChanged)
    inputField.onDeleteBackward = { [weak self] in
      self?.emitInput("\u{7F}")
    }
    inputField.onInsert = { [weak self] data in
      self?.emitInput(data)
      self?.resetInputField()
    }
    inputField.onPaste = { [weak self] in
      self?.emitPaste()
    }

    focusTapGesture.addTarget(self, action: #selector(handleViewportTap))
    terminalViewport.addGestureRecognizer(focusTapGesture)
    scrollPanGesture.addTarget(self, action: #selector(handleViewportPan(_:)))
    scrollPanGesture.maximumNumberOfTouches = 1
    scrollPanGesture.allowedScrollTypesMask = .continuous
    scrollPanGesture.cancelsTouchesInView = false
    terminalViewport.addGestureRecognizer(scrollPanGesture)
    // Mouse wheels send discrete ticks that can fall below one row step, so handle them separately.
    discreteScrollGesture.addTarget(self, action: #selector(handleDiscreteScroll(_:)))
    discreteScrollGesture.allowedScrollTypesMask = .discrete
    discreteScrollGesture.allowedTouchTypes = []
    discreteScrollGesture.cancelsTouchesInView = false
    terminalViewport.addGestureRecognizer(discreteScrollGesture)
    editMenuGesture.addTarget(self, action: #selector(handleViewportLongPress(_:)))
    terminalViewport.addGestureRecognizer(editMenuGesture)
    terminalViewport.addInteraction(editMenuInteraction)
    focusTapGesture.require(toFail: editMenuGesture)

    addSubview(terminalViewport)
    addSubview(inputField)

    // apps/mobile pads the surface by the keyboard and accessory heights from JS; here the
    // viewport ends at the keyboard guide (the accessory bar is part of the keyboard frame), and
    // clears the bars and the home indicator through the safe area.
    NSLayoutConstraint.activate([
      terminalViewport.leadingAnchor.constraint(equalTo: safeAreaLayoutGuide.leadingAnchor),
      terminalViewport.trailingAnchor.constraint(equalTo: safeAreaLayoutGuide.trailingAnchor),
      terminalViewport.topAnchor.constraint(equalTo: safeAreaLayoutGuide.topAnchor),
      terminalViewport.bottomAnchor.constraint(equalTo: keyboardLayoutGuide.topAnchor),

      inputField.trailingAnchor.constraint(equalTo: trailingAnchor),
      inputField.topAnchor.constraint(equalTo: bottomAnchor, constant: 8),
      inputField.widthAnchor.constraint(equalToConstant: 1),
      inputField.heightAnchor.constraint(equalToConstant: 1),
    ])
  }

  required init?(coder: NSCoder) {
    return nil
  }

  deinit {
    destroySurface()
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    updateContentScale()

    let viewportSize = terminalViewport.bounds.size
    if !hasSurface {
      createSurfaceIfPossible()
    }

    guard viewportSize != lastViewportSize || contentScaleFactor != lastContentScale else {
      return
    }

    lastViewportSize = viewportSize
    lastContentScale = contentScaleFactor
    resizeSurface()
  }

  public override func didMoveToWindow() {
    super.didMoveToWindow()

    guard window != nil, autoFocus else { return }
    DispatchQueue.main.async { [weak self] in
      self?.requestKeyboardFocus()
    }
  }

  // The space-bar trackpad can move the caret; typing before the sentinel would send it to the PTY.
  public func textFieldDidChangeSelection(_ textField: UITextField) {
    guard textField.markedTextRange == nil,
      textField.text?.hasPrefix(Self.inputSentinel) == true,
      let selection = textField.selectedTextRange,
      let afterSentinel = textField.position(from: textField.beginningOfDocument, offset: 1),
      textField.compare(selection.start, to: afterSentinel) == .orderedAscending
    else { return }
    let end = textField.compare(selection.end, to: afterSentinel) == .orderedAscending ? afterSentinel : selection.end
    textField.selectedTextRange = textField.textRange(from: afterSentinel, to: end)
  }

  public func textFieldShouldReturn(_ textField: UITextField) -> Bool {
    // Return during a composition commits it; that is not Enter.
    guard textField.markedTextRange == nil else { return false }
    emitInput(TerminalInputSequence.carriageReturn)
    resetInputField()
    return false
  }

  @objc
  private func handleViewportTap() {
    requestKeyboardFocus()
  }

  private func readViewportText() -> String? {
    terminalViewport.viewportText()
  }

  private var verticalScrollStepPoints: CGFloat {
    max(fontSize * Self.verticalScrollStepMultiplier, Self.minimumVerticalScrollStepPoints)
  }

  @objc
  private func handleViewportPan(_ gesture: UIPanGestureRecognizer) {
    guard hasSurface else { return }

    switch gesture.state {
    case .began:
      pendingVerticalScrollPoints = 0
      applyContinuousVerticalScroll(from: gesture)
    case .changed:
      applyContinuousVerticalScroll(from: gesture)
    case .ended:
      applyContinuousVerticalScroll(from: gesture)
      pendingVerticalScrollPoints = 0
    default:
      pendingVerticalScrollPoints = 0
      gesture.setTranslation(.zero, in: terminalViewport)
    }
  }

  private func applyContinuousVerticalScroll(from gesture: UIPanGestureRecognizer) {
    let translation = gesture.translation(in: terminalViewport)
    let stepSize = verticalScrollStepPoints
    let totalVerticalPoints = pendingVerticalScrollPoints + translation.y
    let verticalSteps = Int(totalVerticalPoints / stepSize)
    pendingVerticalScrollPoints = totalVerticalPoints - (CGFloat(verticalSteps) * stepSize)

    let location = gesture.location(in: terminalViewport)
    gesture.setTranslation(.zero, in: terminalViewport)
    emitScroll(rows: -verticalSteps, at: location)
  }

  @objc
  private func handleDiscreteScroll(_ gesture: UIPanGestureRecognizer) {
    guard hasSurface else { return }

    switch gesture.state {
    case .began, .changed, .ended:
      let translation = gesture.translation(in: terminalViewport)
      let location = gesture.location(in: terminalViewport)
      gesture.setTranslation(.zero, in: terminalViewport)

      guard translation.y != 0 else { return }
      var verticalSteps = Int(translation.y / verticalScrollStepPoints)
      if verticalSteps == 0, abs(translation.y) >= abs(translation.x) {
        verticalSteps = translation.y > 0 ? 1 : -1
      }
      emitScroll(rows: -verticalSteps, at: location)
    default:
      gesture.setTranslation(.zero, in: terminalViewport)
    }
  }

  private func emitScroll(rows: Int, at location: CGPoint) {
    guard rows != 0 else { return }
    if let input = terminalViewport.scrollInput(rows: rows, at: location) {
      emitInput(input)
    }
  }

  // Korean keyboards build a syllable by replacing the committed character before the cursor,
  // so the field keeps what was sent and each change goes out as DELs plus the new suffix.
  // Scalars, not Characters: a Thai or Indic mark joins the previous grapheme, and resending
  // that grapheme after one DEL would leave its base twice in a code-point line editor.
  @objc
  private func handleInputEditingChanged() {
    guard inputField.markedTextRange == nil else { return }
    let text = inputField.text ?? ""
    let fieldScalars = text.unicodeScalars
    let sentScalars = sentInput.unicodeScalars
    let commonCount = zip(fieldScalars, sentScalars).prefix { $0.0 == $0.1 }.count
    let unsent = String(String.UnicodeScalarView(sentScalars.dropFirst(commonCount)))
    let added = String(String.UnicodeScalarView(fieldScalars.dropFirst(commonCount)))
    // Some software keyboards deliver Return as an inserted newline instead of textFieldShouldReturn.
    emitInput(String(repeating: "\u{7F}", count: unsent.count) + TerminalInputSequence.normalizingReturn(added))
    sentInput = text
    // A Hangul syllable never spans whitespace; past the cap, keep the last character to compose onto.
    if text.isEmpty || text.last?.isWhitespace == true {
      resetInputField()
    } else if text.count > 64 {
      let last = Self.inputSentinel + String(text.suffix(1))
      inputField.text = last
      sentInput = last
    }
  }

  @objc
  private func handleViewportLongPress(_ gesture: UILongPressGestureRecognizer) {
    guard gesture.state == .began else { return }
    // Freeze the text the user pressed on; output keeps streaming while the menu is open.
    menuText = terminalViewport.viewportText(unwrap: true).flatMap {
      $0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : $0
    }
    guard menuText != nil || canPaste else { return }
    editMenuInteraction.presentEditMenu(
      with: UIEditMenuConfiguration(identifier: nil, sourcePoint: gesture.location(in: terminalViewport))
    )
  }

  public func editMenuInteraction(
    _ interaction: UIEditMenuInteraction,
    menuFor configuration: UIEditMenuConfiguration,
    suggestedActions: [UIMenuElement]
  ) -> UIMenu? {
    // The hidden input field would otherwise add actions such as Scan Text or Writing Tools.
    // Keep the system Paste command: unlike a custom action, it reads without a paste prompt.
    var children: [UIMenuElement] = Self.pasteCommand(in: suggestedActions).map { [$0] } ?? []
    if let text = menuText {
      children.append(
        UIAction(title: "Select Text", image: UIImage(systemName: "text.cursor")) { [weak self] _ in
          self?.presentTextSelection(text)
        })
    }
    return children.isEmpty ? nil : UIMenu(children: children)
  }

  private func presentTextSelection(_ text: String) {
    guard let window else { return }
    var responder: UIResponder? = self
    while let current = responder, !(current is UIViewController) {
      responder = current.next
    }
    guard let presenter = responder as? UIViewController,
      presenter.viewIfLoaded?.window === window,
      presenter.presentedViewController == nil,
      !presenter.isBeingPresented,
      !presenter.isBeingDismissed,
      presenter.transitionCoordinator == nil
    else { return }

    inputField.resignFirstResponder()
    let controller = TerminalTextSelectionViewController(
      text: text, font: terminalMonoFont(family: fontFamily, size: max(fontSize, 14)))
    let navigation = UINavigationController(rootViewController: controller)
    navigation.modalPresentationStyle = .pageSheet
    presenter.present(navigation, animated: !UIAccessibility.isReduceMotionEnabled)
  }

  private static func pasteCommand(in elements: [UIMenuElement]) -> UIMenuElement? {
    for element in elements {
      if let command = element as? UICommand,
         command.action == #selector(UIResponderStandardEditActions.paste(_:)) {
        return command
      }
      if let menu = element as? UIMenu, let command = pasteCommand(in: menu.children) {
        return command
      }
    }
    return nil
  }

  public override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    if action == #selector(UIResponderStandardEditActions.paste(_:)) {
      return canPaste
    }
    return super.canPerformAction(action, withSender: sender)
  }

  public override func paste(_ sender: Any?) {
    emitPaste()
  }

  private var canPaste: Bool {
    !readOnly && UIPasteboard.general.hasStrings
  }

  @objc
  private func handleInputEditingDidBegin() {
    // A composition abandoned by losing focus must not reach the PTY with the next keystroke.
    resetInputField()
  }

  public func resetInputField() {
    inputField.text = Self.inputSentinel
    sentInput = Self.inputSentinel
  }

  public func dismissKeyboard() {
    inputField.resignFirstResponder()
  }

  private var hasSurface: Bool {
    terminalViewport.hasTerminal
  }

  private func createSurfaceIfPossible() {
    guard !hasSurface, !surfaceCreationFailed,
      terminalViewport.bounds.width > 0, terminalViewport.bounds.height > 0
    else { return }
    guard terminalViewport.start() else {
      surfaceCreationFailed = true
      return
    }
    updateVTTheme()
    resizeSurface()
    if let streamedOutput {
      feedData(streamedOutput.data)
    }
  }

  private func resetSurface() {
    destroySurface()
    lastViewportSize = .zero
    lastContentScale = 0
    lastReportedGrid = nil
    surfaceCreationFailed = false
    setNeedsLayout()
  }

  private func applyConfigInPlace() {
    updateVTTheme()
    resizeSurface()
  }

  private func updateVTTheme() {
    terminalViewport.applyTheme(
      foreground: foregroundColorHex, background: backgroundColorHex, config: themeConfig)
  }

  private func destroySurface() {
    terminalViewport.reset()
  }

  public func writeOutput(_ data: String, reset: Bool) {
    let output = streamedOutput ?? TerminalOutputBuffer()
    let bytes = Data(data.utf8)
    output.write(bytes, reset: reset)
    streamedOutput = output
    if reset {
      resetSurface()
    } else if !hasSurface {
      createSurfaceIfPossible()
    } else {
      feedData(bytes)
    }
  }

  private func feedData(_ data: Data) {
    terminalViewport.feed(data)
  }

  private func resizeSurface() {
    guard hasSurface else { return }
    let font = terminalMonoFont(family: fontFamily, size: max(fontSize, 1))
    let fitted = terminalViewport.resize(
      font: font, scale: max(contentScaleFactor, 1), sharedGrid: sharedGrid)
    emitResize(cols: fitted.cols, rows: fitted.rows)
  }

  private func emitResize(cols: Int, rows: Int) {
    guard lastReportedGrid?.cols != cols || lastReportedGrid?.rows != rows else {
      return
    }

    lastReportedGrid = (cols, rows)
    onResize?(cols, rows)
  }

  private func updateContentScale() {
    // The trait collection follows the scene the view is in, which matters once
    // iPhone apps run resizable and on external displays; UIScreen.main does not.
    let scale = traitCollection.displayScale
    if contentScaleFactor != scale {
      contentScaleFactor = scale
    }
  }

  private func requestKeyboardFocus() {
    guard window != nil, !readOnly else { return }
    inputField.becomeFirstResponder()
  }

  private func emitInput(_ data: String, fromUser: Bool = true) {
    guard !readOnly, !data.isEmpty else { return }
    // Ghostty's scroll-to-bottom = keystroke. A viewport left in scrollback stays pinned, so a
    // later clear (ED 3) would leave it below the top of the screen.
    if fromUser { terminalViewport.scrollToBottom() }
    onInput?(data)
  }

  private func emitPaste() {
    guard let text = UIPasteboard.general.string, !text.isEmpty else { return }
    terminalViewport.scrollToBottom()
    onPaste?(text)
  }

  private func applyTheme() {
    backgroundColor = backgroundColorValue
    terminalViewport.backgroundColor = backgroundColorValue
    accessoryBar.backgroundColor = backgroundColorValue
    updateVTTheme()
  }
}

func terminalMonoFont(family: String, size: CGFloat) -> UIFont {
  if family != "ui-monospace", let font = UIFont(name: family, size: size) {
    return font
  }
  return .monospacedSystemFont(ofSize: size, weight: .regular)
}
