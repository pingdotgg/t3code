internal import Foundation
internal import NitroModules
internal import NitroUIRenderer
internal import UIKit
internal import UniformTypeIdentifiers

/// apps/mobile's T3ComposerEditorView (modules/t3-composer-editor) on Nitro. The view owns its text:
/// JS hears edits and answers with the chips for that text, and replaces the whole draft only for
/// programmatic edits (a menu insertion, dictation, a cleared send).
final class HybridComposerEditorView: HybridComposerEditorViewSpec {
  typealias AllowedChildrenType = Never

  let view = ComposerEditorHostView()
  let layoutNode = LayoutNode()
  var parentReference: (any HybridViewSpec)?
  var gestureRecognizers: [any HybridGestureRecognizerSpec] = []

  var placeholder = "" { didSet { view.setPlaceholder(placeholder) } }
  var placeholderHint = "" { didSet { view.setPlaceholderHint(placeholderHint) } }
  var textColor = "" { didSet { view.setTextColor(cssColor(textColor)) } }
  var placeholderColor = "" { didSet { view.setPlaceholderColor(cssColor(placeholderColor)) } }
  var fontSize: Double = 17 { didSet { view.setTypography(size: fontSize, lineHeight: lineHeight) } }
  var fontAsset: String = ""
  var lineHeight: Double = 22 {
    didSet { view.setTypography(size: fontSize, lineHeight: lineHeight) }
  }
  var contentInsetVertical: Double = 0 {
    didSet { view.setContentInsetVertical(CGFloat(contentInsetVertical)) }
  }
  var editable = true { didSet { view.textView.isEditable = editable } }
  var scrollEnabled = false { didSet { view.setScrollEnabled(scrollEnabled) } }
  var enterBehavior = "newline" {
    didSet { view.textView.submitsOnReturn = enterBehavior == "send" }
  }
  var submitTitle = "Send Message" { didSet { view.textView.submitTitle = submitTitle } }
  var alternateSubmitTitle = "Send Message" {
    didSet { view.textView.alternateSubmitTitle = alternateSubmitTitle }
  }
  var textPasteThresholdBytes: Double = 0 {
    didSet { view.textView.textPasteThresholdBytes = Int(textPasteThresholdBytes) }
  }
  var maxInputChars: Double = 0 {
    didSet { view.textView.maxInputChars = maxInputChars > 0 ? Int(maxInputChars) : Int.max }
  }

  func readDocument() throws -> ComposerEditorState {
    view.currentState()
  }

  func setDocument(state: ComposerEditorState, chips: [ComposerChip]) throws {
    view.documentId = state.documentId
    view.setDocument(
      text: state.text, chips: chips,
      selection: (Int(state.selectionStart), Int(state.selectionEnd)))
  }

  func setChips(text: String, chips: [ComposerChip]) throws {
    view.setChips(text: text, chips: chips)
  }

  func setSelection(start: Double, end: Double) throws {
    view.setSourceSelection(start: Int(start), end: Int(end))
  }

  func focusEditor() throws {
    view.textView.becomeFirstResponder()
  }

  func blurEditor() throws {
    view.textView.resignFirstResponder()
  }

  func setOnChange(listener: (any Callback<(ComposerEditorState), Void>)?) throws {
    view.onChange = listener
  }

  func setOnSelectionChange(listener: (any Callback<(ComposerEditorState), Void>)?) throws {
    view.onSelectionChange = listener
  }

  func setOnFocusChange(listener: (any Callback<(Bool), Void>)?) throws {
    view.onFocusChange = listener
  }

  func setOnSubmit(listener: (any Callback<(Bool), Void>)?) throws {
    view.onSubmit = listener
  }

  func setOnPasteImages(listener: (any Callback<([String], Bool, Bool), Void>)?) throws {
    view.onPasteImages = listener
  }

  func setOnPasteText(listener: (any Callback<(String, ComposerEditorState), Void>)?) throws {
    view.onPasteText = listener
  }

  func setOnChipPress(listener: (any Callback<(String, Double, Double), Void>)?) throws {
    view.onChipPress = listener
  }

  func setOnContentSizeChange(listener: (any Callback<(Double, Double, Double), Void>)?) throws {
    view.onContentSizeChange = listener
  }

  func measurePlaceholder(placeholder: String, hint: String, width: Double) throws -> ComposerContentSize {
    let size = view.measurePlaceholder(placeholder, hint: hint, width: CGFloat(width))
    return ComposerContentSize(width: Double(size.width), height: Double(size.height))
  }
}

/// A chip as the editor holds it: the JS payload with integer source offsets.
private struct ChipToken {
  let chip: ComposerChip
  var start: Int { Int(chip.start) }
  var end: Int { Int(chip.end) }
  var source: String { chip.source }

  /// Same chip on screen, wherever it sits in the text.
  func rendersLike(_ other: ChipToken) -> Bool {
    // String == accepts canonically equivalent sources, but their UTF-16 lengths differ.
    chip.label == other.chip.label && chip.detail == other.chip.detail
      && chip.systemImage == other.chip.systemImage && chip.color == other.chip.color
      && source.utf16.elementsEqual(other.source.utf16)
  }
}

private final class ComposerTextAttachment: NSTextAttachment {
  let token: ChipToken

  private let ascender: CGFloat
  private let render: (CGFloat) -> UIImage
  private var renderedWidth: CGFloat = 0

  init(token: ChipToken, ascender: CGFloat, render: @escaping (CGFloat) -> UIImage) {
    self.token = token
    self.ascender = ascender
    self.render = render
    super.init(data: nil, ofType: nil)
  }

  // TextKit can route every tap to the next character if a chip exceeds the line by even a
  // fraction of a point. Fit each new line width without replacing the draft or its undo history.
  override func attachmentBounds(
    for textContainer: NSTextContainer?, proposedLineFragment lineFrag: CGRect,
    glyphPosition position: CGPoint, characterIndex charIndex: Int
  ) -> CGRect {
    let width = floor(lineFrag.width - 2 * (textContainer?.lineFragmentPadding ?? 0))
    guard width > 0 else { return .zero }
    if width != renderedWidth {
      renderedWidth = width
      let chip = render(width)
      image = chip
      bounds = CGRect(x: 0, y: ascender - chip.size.height, width: chip.size.width, height: chip.size.height)
    }
    return bounds
  }

  required init?(coder: NSCoder) {
    nil
  }
}

private final class ChipAccessibilityElement: UIAccessibilityElement {
  var activate: (() -> Bool)?

  override func accessibilityActivate() -> Bool {
    activate?() ?? false
  }
}

/// While the editor has focus, a drag that starts in it selects text, so the stack's back gestures
/// (iOS 26's full-screen one included) wait for this recognizer to fail instead of moving the page.
private final class ComposerBackGestureBlocker: UIPanGestureRecognizer, UIGestureRecognizerDelegate {
  private weak var textView: UITextView?

  init(textView: UITextView) {
    self.textView = textView
    super.init(target: nil, action: nil)
    cancelsTouchesInView = false
    delaysTouchesEnded = false
    delegate = self
  }

  override func shouldBeRequiredToFail(by otherGestureRecognizer: UIGestureRecognizer) -> Bool {
    var responder = textView?.next
    while let current = responder {
      if let navigation = current as? UINavigationController {
        if otherGestureRecognizer === navigation.interactivePopGestureRecognizer { return true }
        if #available(iOS 26.0, *),
          otherGestureRecognizer === navigation.interactiveContentPopGestureRecognizer
        {
          return true
        }
      }
      responder = current.next
    }
    return false
  }

  func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
    textView?.isFirstResponder == true
  }

  func gestureRecognizer(
    _ gestureRecognizer: UIGestureRecognizer,
    shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
  ) -> Bool {
    true
  }
}

/// Where a paste waits for JS to import it: an image as `pasted-<uuid>.<extension>`, a document
/// as `<uuid>-<name>`, which JS reads the attachment's name back from.
enum ComposerPasteStaging {
  static let directoryName = "t3-composer-paste"
  static let imagePrefix = "pasted-"

  static func isDocument(_ url: URL) -> Bool {
    url.deletingLastPathComponent().lastPathComponent == directoryName
      && !url.lastPathComponent.hasPrefix(imagePrefix)
  }
}

final class ComposerTextView: UITextView {
  private static let stalePastedImageAge: TimeInterval = 60 * 60

  var onPasteImages: (([String], Bool, Bool) -> Void)?
  private var pendingImageLoads = 0
  var onPasteText: ((String) -> Void)?
  var onSubmit: ((Bool) -> Void)?
  var textPasteThresholdBytes = 0
  var maxInputChars = Int.max
  var submitsOnReturn = false
  /// JS supplies the send outcomes so the iPad Command-hold overlay names the configured actions.
  var submitTitle = "Send Message"
  var alternateSubmitTitle = "Send Message"
  private var bypassTextPasteInterception = false
  private var isShowingInlinePrediction = false

  override var keyCommands: [UIKeyCommand]? {
    var commands = super.keyCommands ?? []
    guard isEditable, markedTextRange == nil else { return commands }
    func command(_ modifiers: UIKeyModifierFlags, _ action: Selector, _ title: String) {
      let command = UIKeyCommand(input: "\r", modifierFlags: modifiers, action: action)
      command.discoverabilityTitle = title
      command.wantsPriorityOverSystemBehavior = true
      commands.append(command)
    }
    if submitsOnReturn {
      command([], #selector(submitMessage(_:)), submitTitle)
      command(.command, #selector(submitMessageAlternate(_:)), alternateSubmitTitle)
      command(.shift, #selector(insertNewline(_:)), "New Line")
    } else {
      command(.command, #selector(submitMessage(_:)), submitTitle)
      command([.command, .shift], #selector(submitMessageAlternate(_:)), alternateSubmitTitle)
    }
    if textPasteThresholdBytes > 0 {
      let pasteAsText = UIKeyCommand(
        input: "v", modifierFlags: [.command, .shift], action: #selector(pasteInline(_:)))
      pasteAsText.discoverabilityTitle = "Paste as Text"
      pasteAsText.wantsPriorityOverSystemBehavior = true
      commands.append(pasteAsText)
    }
    return commands
  }

  @objc private func submitMessage(_ sender: UIKeyCommand) {
    guard isEditable, markedTextRange == nil else { return }
    onSubmit?(false)
  }

  @objc private func submitMessageAlternate(_ sender: UIKeyCommand) {
    guard isEditable, markedTextRange == nil else { return }
    onSubmit?(true)
  }

  @objc private func insertNewline(_ sender: UIKeyCommand) {
    guard isEditable, markedTextRange == nil else { return }
    insertText("\n")
  }

  @objc private func pasteInline(_ sender: UIKeyCommand) {
    bypassTextPasteInterception = true
    defer { bypassTextPasteInterception = false }
    paste(sender)
  }

  override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    if action == #selector(submitMessage(_:)) || action == #selector(submitMessageAlternate(_:))
      || action == #selector(insertNewline(_:))
    {
      return isEditable && markedTextRange == nil
    }
    if action == #selector(paste(_:)), isEditable {
      let pasteboard = UIPasteboard.general
      if pasteboard.hasImages
        || pasteboard.itemProviders.contains(where: {
          $0.canLoadObject(ofClass: UIImage.self) || Self.pastedFileType(of: $0) != nil
        })
      {
        return true
      }
    }
    return super.canPerformAction(action, withSender: sender)
  }

  override func canPaste(_ itemProviders: [NSItemProvider]) -> Bool {
    guard isEditable else { return false }
    // UIKit checks canPaste before forwarding a drag to UITextDropDelegate.
    if !itemProviders.isEmpty,
      itemProviders.allSatisfy({ $0.canLoadObject(ofClass: UIImage.self) })
    {
      return true
    }
    return super.canPaste(itemProviders)
  }

  override func paste(itemProviders: [NSItemProvider]) {
    guard isEditable else { return }
    if !itemProviders.isEmpty,
      itemProviders.allSatisfy({ $0.canLoadObject(ofClass: UIImage.self) })
    {
      loadAttachments(from: itemProviders)
      return
    }
    super.paste(itemProviders: itemProviders)
  }

  override func paste(_ sender: Any?) {
    guard isEditable else { return }
    let pasteboard = UIPasteboard.general
    let providers = pasteboard.itemProviders
    // A file copied beside separate text items pastes the text, so the text is never dropped.
    let pastesFiles = providers.allSatisfy {
      $0.canLoadObject(ofClass: UIImage.self) || Self.pastedFileType(of: $0) != nil
    }
    let attachmentProviders = providers.filter {
      $0.canLoadObject(ofClass: UIImage.self) || (pastesFiles && Self.pastedFileType(of: $0) != nil)
    }
    if !attachmentProviders.isEmpty {
      loadAttachments(from: attachmentProviders)
      return
    }
    let images = pasteboard.images ?? []
    if !images.isEmpty {
      let urls = images.compactMap { $0.pngData() }.compactMap {
        Self.writeTemporaryImage($0, fileExtension: "png")
      }
      onPasteImages?(urls, pendingImageLoads > 0, urls.count != images.count)
      return
    }
    // pasteboard.string is only the first item; super.paste inserts every text item.
    if !bypassTextPasteInterception, let text = pasteboard.strings?.joined(),
      shouldInterceptTextPaste(text)
    {
      onPasteText?(text)
      return
    }
    if let strings = pasteboard.strings, !strings.isEmpty,
      pasteIntoOpeningFence(strings.joined(separator: "\n"))
    {
      return
    }
    super.paste(sender)
  }

  private static let openingFenceRegex = try? NSRegularExpression(
    pattern: "^(`{3,}|~{3,})[ \\t]*[^\\s`~]*[ \\t]*\\r?$"
  )
  private static let codeFenceRegex = try? NSRegularExpression(
    pattern: "^(`{3,}|~{3,})([^\\n]*)$"
  )
  private static let closingFenceRegex = try? NSRegularExpression(
    pattern: "^(`{3,}|~{3,})[ \\t]*\\r?$"
  )

  private static func matchedFence(_ text: String, regex: NSRegularExpression?) -> String? {
    let nsText = text as NSString
    let range = NSRange(location: 0, length: nsText.length)
    guard let match = regex?.firstMatch(in: text, range: range) else { return nil }
    return nsText.substring(with: match.range(at: 1))
  }

  private static func openingFencePrefix(_ line: String) -> String? {
    let nsLine = line as NSString
    let range = NSRange(location: 0, length: nsLine.length)
    guard let match = codeFenceRegex?.firstMatch(in: line, range: range) else { return nil }
    let fence = nsLine.substring(with: match.range(at: 1))
    let info = nsLine.substring(with: match.range(at: 2))
    return fence.hasPrefix("`") && info.contains("`") ? nil : fence
  }

  private static func isClosingFence(_ lineAfter: String, matching fence: String) -> Bool {
    guard let closeFence = matchedFence(lineAfter, regex: closingFenceRegex) else { return false }
    return closeFence.first == fence.first && closeFence.count >= fence.count
  }

  private static func nextCodeFence(_ line: String, openFence: String?) -> String? {
    guard let openFence else { return openingFencePrefix(line) }
    return isClosingFence(line, matching: openFence) ? nil : openFence
  }

  private static func isInsideUnclosedCodeBlock(
    in nsText: NSString,
    lineStartIndex: Int,
    lineBefore: String
  ) -> Bool {
    guard lineStartIndex > 0 else { return false }
    let prefix = nsText.substring(to: lineStartIndex - 1)
    var openFence: String?
    for line in prefix.components(separatedBy: "\n") {
      openFence = nextCodeFence(line, openFence: openFence)
    }
    return openFence.map { !isClosingFence(lineBefore, matching: $0) } ?? false
  }

  private static func hasLineBreak(_ text: String) -> Bool {
    text.unicodeScalars.contains("\n") || text.unicodeScalars.contains("\r")
  }

  private static func leadingFencePadding(_ pasted: String) -> String {
    let first = pasted.unicodeScalars.first
    return (first == "\n" || first == "\r") ? "" : "\n"
  }

  private static func trailingFencePadding(_ pasted: String, closesAfter: Bool) -> String {
    let last = pasted.unicodeScalars.last
    return closesAfter && last != "\n" && last != "\r" ? "\n" : ""
  }

  private static func padOpeningFencePaste(
    lineBefore: String,
    lineAfter: String,
    pasted: String
  ) -> (padded: String, cursorOffset: Int)? {
    guard hasLineBreak(pasted),
      let fence = matchedFence(lineBefore, regex: openingFenceRegex) else {
      return nil
    }
    let afterEmpty = lineAfter.isEmpty || lineAfter == "\r"
    let closesAfter = !afterEmpty && isClosingFence(lineAfter, matching: fence)
    guard afterEmpty || closesAfter else { return nil }
    let prefix = leadingFencePadding(pasted)
    let suffix = trailingFencePadding(pasted, closesAfter: closesAfter)
    let offset = (prefix as NSString).length + (pasted as NSString).length
    return ("\(prefix)\(pasted)\(suffix)", offset)
  }

  private func lineHasAttachment(_ range: NSRange) -> Bool {
    var found = false
    textStorage.enumerateAttribute(.attachment, in: range, options: []) { value, _, stop in
      if value != nil {
        found = true
        stop.pointee = true
      }
    }
    return found
  }

  private func openingFenceLineBounds(
    in nsText: NSString,
    start: Int,
    end: Int
  ) -> (lineStart: Int, lineEnd: Int) {
    let beforeSlice = start > 0 ? nsText.substring(to: start) : ""
    let lineStart = (beforeSlice as NSString).range(of: "\n", options: .backwards).location
    let lineStartIndex = lineStart == NSNotFound ? 0 : lineStart + 1
    let afterSearch = NSRange(location: end, length: nsText.length - end)
    let nextNewline = nsText.range(of: "\n", options: [], range: afterSearch).location
    let lineEndIndex = nextNewline == NSNotFound ? nsText.length : nextNewline
    return (lineStartIndex, lineEndIndex)
  }

  private func textRange(start: Int, end: Int) -> UITextRange? {
    guard let startPos = position(from: beginningOfDocument, offset: start),
      let endPos = position(from: beginningOfDocument, offset: end)
    else { return nil }
    return textRange(from: startPos, to: endPos)
  }

  private func shouldRedirectOpeningFenceOverflow(_ paddedText: String) -> Bool {
    !bypassTextPasteInterception &&
      textPasteThresholdBytes > 0 &&
      onPasteText != nil &&
      exceedsInputLimit(paddedText)
  }

  private func pasteIntoOpeningFence(_ pasted: String) -> Bool {
    let nsText = attributedText.string as NSString
    let start = min(max(0, selectedRange.location), nsText.length)
    let end = min(max(start, NSMaxRange(selectedRange)), nsText.length)
    let (lineStartIndex, lineEndIndex) = openingFenceLineBounds(
      in: nsText,
      start: start,
      end: end
    )
    let lineRange = NSRange(location: lineStartIndex, length: lineEndIndex - lineStartIndex)
    let lineBefore = nsText.substring(
      with: NSRange(location: lineStartIndex, length: start - lineStartIndex)
    )
    guard !lineHasAttachment(lineRange),
      !Self.isInsideUnclosedCodeBlock(
        in: nsText,
        lineStartIndex: lineStartIndex,
        lineBefore: lineBefore
      )
    else { return false }
    let lineAfter = nsText.substring(with: NSRange(location: end, length: lineEndIndex - end))
    guard let padded = Self.padOpeningFencePaste(
      lineBefore: lineBefore,
      lineAfter: lineAfter,
      pasted: pasted
    ),
      let replaceRange = textRange(start: start, end: end)
    else { return false }
    if shouldRedirectOpeningFenceOverflow(padded.padded) {
      onPasteText?(pasted)
      return true
    }
    replace(replaceRange, withText: padded.padded)
    selectedRange = NSRange(location: start + padded.cursorOffset, length: 0)
    return true
  }

  private func exceedsInputLimit(_ text: String) -> Bool {
    let pastedLength = (text as NSString).length
    // Chips occupy one display character but expand to their source in the submitted message.
    // Measure that source, including the replaced selection.
    let sourceLength = sourceOffset(forDisplayOffset: attributedText.length)
    let selectedLength =
      sourceOffset(forDisplayOffset: NSMaxRange(selectedRange))
      - sourceOffset(forDisplayOffset: selectedRange.location)
    return sourceLength - selectedLength + pastedLength > maxInputChars
  }

  private func shouldInterceptTextPaste(_ text: String) -> Bool {
    guard textPasteThresholdBytes > 0, !text.isEmpty else { return false }
    let pastedLength = (text as NSString).length
    if pastedLength >= textPasteThresholdBytes || text.utf8.count >= textPasteThresholdBytes {
      return true
    }
    return exceedsInputLimit(text)
  }

  override func deleteBackward() {
    guard selectedRange.length == 0, selectedRange.location > 0 else {
      super.deleteBackward()
      return
    }
    let previous = selectedRange.location - 1
    if textStorage.attribute(.attachment, at: previous, effectiveRange: nil)
      is ComposerTextAttachment
    {
      replaceDisplayRange(NSRange(location: previous, length: 1))
      return
    }
    super.deleteBackward()
  }

  /// Through UITextInput, so the edit joins undo and reaches the delegate like typing.
  private func replaceDisplayRange(_ range: NSRange) {
    guard let start = position(from: beginningOfDocument, offset: range.location),
      let end = position(from: start, offset: range.length),
      let textRange = textRange(from: start, to: end)
    else { return }
    replace(textRange, withText: "")
  }

  override func copy(_ sender: Any?) {
    guard selectedRange.length > 0 else { return super.copy(sender) }
    UIPasteboard.general.string = serializedText(in: selectedRange)
  }

  override func cut(_ sender: Any?) {
    guard isEditable, selectedRange.length > 0 else { return super.cut(sender) }
    copy(sender)
    replaceDisplayRange(selectedRange)
  }

  func loadAttachments(from providers: [NSItemProvider]) {
    guard !providers.isEmpty else { return }
    pendingImageLoads += 1
    onPasteImages?([], true, false)
    let group = DispatchGroup()
    let lock = NSLock()
    var images = [(data: Data, fileExtension: String)?](repeating: nil, count: providers.count)
    var files = [String?](repeating: nil, count: providers.count)
    for (index, provider) in providers.enumerated() {
      group.enter()
      // An image that also offers a file representation stays one image.
      if !provider.canLoadObject(ofClass: UIImage.self),
        let type = Self.pastedFileType(of: provider)
      {
        let load = { (suggestedName: String?) in
          _ = provider.loadFileRepresentation(forTypeIdentifier: type.identifier) { url, _ in
            // The provider deletes its file when this handler returns.
            let file = Self.copyTemporaryFile(url, suggestedName: suggestedName, type: type)
            lock.lock()
            files[index] = file
            lock.unlock()
            group.leave()
          }
        }
        // Without a suggested name the loaded copy has a generic one, such as "PDF document.pdf".
        if provider.suggestedName == nil,
          provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier)
        {
          _ = provider.loadObject(ofClass: URL.self) { url, _ in load(url?.lastPathComponent) }
        } else {
          load(provider.suggestedName)
        }
        continue
      }
      let store = { (image: (data: Data, fileExtension: String)?) in
        lock.lock()
        images[index] = image
        lock.unlock()
        group.leave()
      }
      let loadPNG = {
        _ = provider.loadObject(ofClass: UIImage.self) { object, _ in
          store((object as? UIImage)?.pngData().map { ($0, "png") })
        }
      }
      // Re-encoding a photo as PNG inflates it and keeps only a GIF's first frame, so pass the
      // provider's own encoding through when the attachment path reads it.
      if let original = Self.passthroughImageType(of: provider) {
        _ = provider.loadDataRepresentation(forTypeIdentifier: original.type.identifier) {
          data, _ in
          if let data { store((data, original.fileExtension)) } else { loadPNG() }
        }
      } else {
        loadPNG()
      }
    }
    group.notify(queue: .main) { [weak self] in
      guard let self else { return }
      self.pendingImageLoads -= 1
      // The editor may have locked for a queued send since it accepted this paste.
      let urls = zip(images, files).compactMap { image, file in
        file ?? image.flatMap { Self.writeTemporaryImage($0.data, fileExtension: $0.fileExtension) }
      }
      self.onPasteImages?(urls, self.pendingImageLoads > 0, urls.count != providers.count)
    }
  }

  /// iOS shows an inline prediction by adding grey marked text after the caret. Compositions, such
  /// as Japanese, use marked text too, but the user typed those, so they stay in the draft.
  override func setAttributedMarkedText(_ markedText: NSAttributedString?, selectedRange: NSRange) {
    isShowingInlinePrediction =
      markedText.map {
        $0.length > 0 && $0.attribute(.foregroundColor, at: 0, effectiveRange: nil) != nil
      } == true && NSEqualRanges(selectedRange, NSRange(location: 0, length: 0))
    super.setAttributedMarkedText(markedText, selectedRange: selectedRange)
  }

  override func setMarkedText(_ markedText: String?, selectedRange: NSRange) {
    isShowingInlinePrediction = false
    super.setMarkedText(markedText, selectedRange: selectedRange)
  }

  fileprivate var inlinePredictionRange: NSRange? {
    guard isShowingInlinePrediction, let marked = markedTextRange else { return nil }
    return NSRange(
      location: offset(from: beginningOfDocument, to: marked.start),
      length: offset(from: marked.start, to: marked.end)
    )
  }

  /// The draft: everything in the editor except an inline prediction the user has not accepted.
  func serializedText() -> String {
    let length = attributedText.length
    guard let prediction = inlinePredictionRange else {
      return serializedText(in: NSRange(location: 0, length: length))
    }
    let end = NSMaxRange(prediction)
    return serializedText(in: NSRange(location: 0, length: prediction.location))
      + serializedText(in: NSRange(location: end, length: length - end))
  }

  func serializedText(in range: NSRange) -> String {
    guard range.length > 0 else { return "" }
    let source = NSMutableString()
    let string = attributedText.string as NSString
    attributedText.enumerateAttribute(.attachment, in: range) { value, attributeRange, _ in
      if let attachment = value as? ComposerTextAttachment {
        source.append(attachment.token.source)
      } else {
        source.append(string.substring(with: attributeRange))
      }
    }
    return source as String
  }

  func sourceOffset(forDisplayOffset displayOffset: Int) -> Int {
    let bounded = max(0, min(attributedText.length, displayOffset))
    guard bounded > 0 else { return 0 }
    var offset = 0
    attributedText.enumerateAttribute(.attachment, in: NSRange(location: 0, length: bounded)) {
      value, attributeRange, _ in
      if let attachment = value as? ComposerTextAttachment {
        offset += (attachment.token.source as NSString).length
      } else {
        offset += attributeRange.length
      }
    }
    if let prediction = inlinePredictionRange, prediction.location < bounded {
      offset -= min(bounded, NSMaxRange(prediction)) - prediction.location
    }
    return offset
  }

  private static let passthroughImageTypes: [(type: UTType, fileExtension: String)] = [
    (.gif, "gif"), (.jpeg, "jpg"), (.heic, "heic"), (.png, "png"), (.webP, "webp"),
  ]

  /// Providers list representations best first, so the first supported one is the original.
  private static func passthroughImageType(
    of provider: NSItemProvider
  ) -> (type: UTType, fileExtension: String)? {
    for identifier in provider.registeredTypeIdentifiers {
      guard let registered = UTType(identifier) else { continue }
      if let match = passthroughImageTypes.first(where: { registered.conforms(to: $0.type) }) {
        return match
      }
    }
    return nil
  }

  /// The type to load when a provider carries a document rather than rich text or a link.
  private static func pastedFileType(of provider: NSItemProvider) -> UTType? {
    let types = provider.registeredTypeIdentifiers.compactMap { UTType($0) }
    // A copied file can list its file URL as `public.url` too.
    let hasFileURL = types.contains { $0.conforms(to: .fileURL) }
    let isTextOrLink = types.contains { type in
      [.text, .rtfd, .flatRTFD, .webArchive].contains { type.conforms(to: $0) }
        || (type.conforms(to: .url) && !hasFileURL)
    }
    guard !isTextOrLink else { return nil }
    return types.first { $0.conforms(to: .data) && !$0.conforms(to: .url) }
  }

  /// A failed load or copy still returns the URL, so JS reports the missing file by name.
  private static func copyTemporaryFile(_ source: URL?, suggestedName: String?, type: UTType)
    -> String?
  {
    let sourceExtension = source?.pathExtension ?? ""
    let fileExtension =
      sourceExtension.isEmpty ? type.preferredFilenameExtension ?? "" : sourceExtension
    var name = (suggestedName ?? source?.lastPathComponent ?? "file")
      .replacingOccurrences(of: "/", with: "-")
    if !fileExtension.isEmpty,
      (name as NSString).pathExtension.lowercased() != fileExtension.lowercased()
    {
      name += ".\(fileExtension)"
    }
    let prefix = "\(UUID().uuidString)-"
    // Keep the tail, which has the extension, within the 255-byte filename limit.
    while prefix.utf8.count + name.utf8.count > 255 {
      name.removeFirst()
    }
    guard let destination = try? temporaryPasteDirectory().appendingPathComponent(prefix + name)
    else { return nil }
    if let source, (try? FileManager.default.copyItem(at: source, to: destination)) != nil {
      // Copies keep the source's date, which the stale-file sweep reads.
      try? FileManager.default.setAttributes(
        [.modificationDate: Date()], ofItemAtPath: destination.path)
    }
    return destination.absoluteString
  }

  private static func temporaryPasteDirectory() throws -> URL {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent(ComposerPasteStaging.directoryName, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    removeStaleTemporaryImages(in: directory)
    return directory
  }

  private static func writeTemporaryImage(_ data: Data, fileExtension: String) -> String? {
    do {
      let url = try temporaryPasteDirectory().appendingPathComponent(
        "\(ComposerPasteStaging.imagePrefix)\(UUID().uuidString).\(fileExtension)")
      try data.write(to: url, options: .atomic)
      return url.absoluteString
    } catch {
      return nil
    }
  }

  private static func removeStaleTemporaryImages(in directory: URL) {
    let cutoff = Date().addingTimeInterval(-stalePastedImageAge)
    let keys: [URLResourceKey] = [.contentModificationDateKey, .isRegularFileKey]
    guard
      let urls = try? FileManager.default.contentsOfDirectory(
        at: directory, includingPropertiesForKeys: keys, options: [.skipsHiddenFiles])
    else { return }
    for url in urls {
      guard let values = try? url.resourceValues(forKeys: Set(keys)), values.isRegularFile == true,
        let modifiedAt = values.contentModificationDate, modifiedAt < cutoff
      else { continue }
      try? FileManager.default.removeItem(at: url)
    }
  }
}

final class ComposerEditorHostView: UIView, UITextViewDelegate, UITextDropDelegate,
  UIGestureRecognizerDelegate
{
  // This view reads `layoutManager`, which otherwise swaps a live TextKit 2 view to TextKit 1
  // mid-edit; that swap can leave typed text laid out but never drawn.
  let textView = ComposerTextView(usingTextLayoutManager: false)
  private let placeholderLabel = UILabel()
  private var placeholder = ""
  private var placeholderHint = ""
  private var placeholderColor: UIColor = .placeholderText
  var documentId: Double = 0
  /// The source text JS last heard about, or set.
  private var value = ""
  private var tokens: [ChipToken] = []
  private var textColor: UIColor = .label
  private var fontSize: CGFloat = 17
  private var lineHeight: CGFloat = 22
  private var isApplyingDocument = false
  private var lastContentSize = CGRect(x: -1, y: -1, width: -1, height: -1)
  private var needsSelectionReveal = false
  /// Chips that arrived during an IME composition; applied once it commits.
  private var deferredChips: (text: String, chips: [ComposerChip])?

  var onChange: (any Callback<(ComposerEditorState), Void>)?
  var onSelectionChange: (any Callback<(ComposerEditorState), Void>)?
  var onFocusChange: (any Callback<(Bool), Void>)?
  var onSubmit: (any Callback<(Bool), Void>)?
  var onPasteImages: (any Callback<([String], Bool, Bool), Void>)?
  var onPasteText: (any Callback<(String, ComposerEditorState), Void>)?
  var onChipPress: (any Callback<(String, Double, Double), Void>)?
  var onContentSizeChange: (any Callback<(Double, Double, Double), Void>)?

  override init(frame: CGRect) {
    super.init(frame: frame)
    clipsToBounds = true
    textView.delegate = self
    textView.textDropDelegate = self
    textView.backgroundColor = .clear
    textView.textContainerInset = .zero
    textView.textContainer.lineFragmentPadding = 0
    textView.isScrollEnabled = false
    textView.bounces = false
    textView.contentInsetAdjustmentBehavior = .never
    textView.showsVerticalScrollIndicator = true
    // Scrolling a long draft must not drag the keyboard away; the feed above owns that gesture.
    textView.keyboardDismissMode = .none
    if #available(iOS 26.0, *) {
      // UIKit can attach a nearby bar's scroll edge effect to this text view; its backdrop then
      // draws over the typed text while the caret stays visible.
      for edge in [
        textView.topEdgeEffect, textView.leftEdgeEffect, textView.bottomEdgeEffect,
        textView.rightEdgeEffect,
      ] {
        edge.isHidden = true
      }
    }
    textView.onPasteImages = { [weak self] urls, loading, providerFailed in
      self?.onPasteImages?.callAndForget(urls, loading, providerFailed)
    }
    textView.onPasteText = { [weak self] text in
      guard let self else { return }
      self.onPasteText?.callAndForget(text, self.currentState())
    }
    textView.onSubmit = { [weak self] alternate in self?.onSubmit?.callAndForget(alternate) }
    let chipTap = UITapGestureRecognizer(target: self, action: #selector(openChip(_:)))
    chipTap.cancelsTouchesInView = false
    chipTap.delegate = self
    textView.addGestureRecognizer(chipTap)
    textView.addGestureRecognizer(ComposerBackGestureBlocker(textView: textView))
    addSubview(textView)

    placeholderLabel.numberOfLines = 1
    placeholderLabel.textColor = .placeholderText
    placeholderLabel.isUserInteractionEnabled = false
    addSubview(placeholderLabel)
    applyTypography()
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  // MARK: Props

  func setPlaceholder(_ placeholder: String) {
    self.placeholder = placeholder
    applyPlaceholder()
  }

  func setPlaceholderHint(_ placeholderHint: String) {
    self.placeholderHint = placeholderHint
    applyPlaceholder()
  }

  // A hinted placeholder is an offer the user can take, so it wraps to show whole, and an empty
  // draft reports its size. A plain one stays on one line.
  private func applyPlaceholder() {
    if placeholderHint.isEmpty {
      placeholderLabel.numberOfLines = 1
      placeholderLabel.text = placeholder
      placeholderLabel.textColor = placeholderColor
      textView.accessibilityLabel = placeholder
    } else {
      placeholderLabel.numberOfLines = 4
      placeholderLabel.lineBreakMode = .byTruncatingTail
      placeholderLabel.attributedText = hintedPlaceholder(placeholder, hint: placeholderHint)
      textView.accessibilityLabel = placeholder + ", " + placeholderHint
    }
    setNeedsLayout()
  }

  private func hintedPlaceholder(_ placeholder: String, hint: String) -> NSAttributedString {
    var attributes = baseAttributes()
    attributes[.foregroundColor] = placeholderColor
    let text = NSMutableAttributedString(string: placeholder, attributes: attributes)
    text.append(NSAttributedString(string: "\u{2002}", attributes: attributes))
    let pill = NSMutableAttributedString(
      attributedString: composerHintPill(hint, font: placeholderLabel.font, color: placeholderColor))
    pill.addAttributes(attributes, range: NSRange(location: 0, length: pill.length))
    text.append(pill)
    return text
  }

  /// The size `emitContentSizeIfNeeded` reports for an empty draft showing this hinted placeholder at `width`.
  func measurePlaceholder(_ placeholder: String, hint: String, width: CGFloat) -> CGSize {
    let inset = textView.textContainerInset
    let label = UILabel()
    label.font = placeholderLabel.font
    label.numberOfLines = 4
    label.lineBreakMode = .byTruncatingTail
    label.attributedText = hintedPlaceholder(placeholder, hint: hint)
    let fitted = label.sizeThatFits(
      CGSize(width: max(0, width - inset.left - inset.right), height: .greatestFiniteMagnitude))
    let height = max(lineHeight, ceil(fitted.height))
    return CGSize(width: height <= lineHeight + 0.5 ? ceil(fitted.width) : 0, height: height)
  }

  private func fittedPlaceholderSize() -> CGSize {
    let inset = textView.textContainerInset
    return placeholderLabel.sizeThatFits(
      CGSize(width: max(0, bounds.width - inset.left - inset.right), height: .greatestFiniteMagnitude))
  }

  func setTextColor(_ color: UIColor?) {
    textColor = color ?? .label
    textView.textColor = textColor
    rebuild()
  }

  func setPlaceholderColor(_ color: UIColor?) {
    placeholderColor = color ?? .placeholderText
    applyPlaceholder()
  }

  func setTypography(size: Double, lineHeight: Double) {
    fontSize = CGFloat(size)
    self.lineHeight = CGFloat(lineHeight)
    applyTypography()
    rebuild()
  }

  func setContentInsetVertical(_ inset: CGFloat) {
    textView.textContainerInset = UIEdgeInsets(top: inset, left: 0, bottom: inset, right: 0)
    lastContentSize = CGRect(x: -1, y: -1, width: -1, height: -1)
    setNeedsLayout()
  }

  func setScrollEnabled(_ enabled: Bool) {
    guard textView.isScrollEnabled != enabled else { return }
    textView.isScrollEnabled = enabled
    if enabled { revealSelectionAfterLayout() }
  }

  // MARK: Document

  func setDocument(text: String, chips: [ComposerChip], selection: (Int, Int)) {
    if textView.markedTextRange != nil {
      isApplyingDocument = true
      textView.unmarkText()
      isApplyingDocument = false
    }
    deferredChips = nil
    value = text
    tokens = validTokens(chips, in: text)
    rebuild(selection: selection)
  }

  func setChips(text: String, chips: [ComposerChip]) {
    guard text == value else { return }
    if textView.markedTextRange != nil {
      deferredChips = (text, chips)
      return
    }
    deferredChips = nil
    let next = validTokens(chips, in: text)
    // Rebuild only when a chip on screen would look different: typing before a chip moves its
    // offsets, and a rebuild there makes iOS autocorrect behind the caret and drops UIKit's Redo.
    let rendered = renderedTokens()
    tokens = next
    guard !next.elementsEqual(rendered, by: { $0.rendersLike($1) }) else { return }
    rebuild()
  }

  func setSourceSelection(start: Int, end: Int) {
    let range = displayRange(start: start, end: end)
    guard NSMaxRange(range) <= textView.attributedText.length,
      !NSEqualRanges(range, textView.selectedRange)
    else { return }
    // Assigning selectedRange resets the keyboard's autocorrect context, even when unchanged.
    isApplyingDocument = true
    textView.selectedRange = range
    isApplyingDocument = false
    revealSelectionAfterLayout()
  }

  private func validTokens(_ chips: [ComposerChip], in text: String) -> [ChipToken] {
    let source = text as NSString
    var cursor = 0
    var result: [ChipToken] = []
    for chip in chips.sorted(by: { $0.start < $1.start }) {
      let token = ChipToken(chip: chip)
      guard token.start >= cursor, token.end > token.start, token.end <= source.length,
        source.substring(with: NSRange(location: token.start, length: token.end - token.start))
          == token.source
      else { continue }
      result.append(token)
      cursor = token.end
    }
    return result
  }

  /// Rebuilds the attributed text from `value` and `tokens`, keeping the source selection.
  private func rebuild(selection: (Int, Int)? = nil) {
    let previous = sourceSelection()
    let target = selection ?? previous
    let offset = textView.contentOffset
    isApplyingDocument = true
    textView.attributedText = makeAttributedDocument()
    textView.selectedRange = displayRange(start: target.0, end: target.1)
    textView.typingAttributes = baseAttributes()
    isApplyingDocument = false
    if textView.isScrollEnabled { textView.contentOffset = offset }
    updatePlaceholderVisibility()
    if selection != nil { revealSelectionAfterLayout() } else { setNeedsLayout() }
    emitContentSizeIfNeeded()
  }

  private func makeAttributedDocument() -> NSAttributedString {
    let result = NSMutableAttributedString()
    let source = value as NSString
    var cursor = 0
    for token in tokens {
      if token.start > cursor {
        result.append(
          NSAttributedString(
            string: source.substring(with: NSRange(location: cursor, length: token.start - cursor)),
            attributes: baseAttributes()))
      }
      result.append(attachmentString(token))
      cursor = token.end
    }
    if cursor < source.length {
      result.append(
        NSAttributedString(
          string: source.substring(from: cursor), attributes: baseAttributes()))
    }
    return result
  }

  private func attachmentString(_ token: ChipToken) -> NSAttributedString {
    let color = cssColor(token.chip.color) ?? textColor
    let font = UIFont.systemFont(ofSize: fontSize, weight: .medium)
    let attachment = ComposerTextAttachment(token: token, ascender: font.ascender) { width in
      Self.renderChip(token.chip, color: color, font: font, maximumWidth: width)
    }
    let string = NSMutableAttributedString(attachment: attachment)
    string.addAttributes(baseAttributes(), range: NSRange(location: 0, length: string.length))
    return string
  }

  /// apps/mobile's chip: its icon and label in the accent color, no fill.
  private static func renderChip(
    _ chip: ComposerChip, color: UIColor, font: UIFont, maximumWidth: CGFloat
  ) -> UIImage {
    let paragraph = NSMutableParagraphStyle()
    paragraph.alignment = .left
    paragraph.lineBreakMode = .byTruncatingMiddle
    let label = NSMutableAttributedString(
      string: chip.label,
      attributes: [.font: font, .foregroundColor: color, .paragraphStyle: paragraph])
    // The size reads as metadata, a step down from the name, like the web chip.
    if !chip.detail.isEmpty {
      label.append(
        NSAttributedString(
          string: " \(chip.detail)",
          attributes: [
            .font: font.withSize(font.pointSize * 0.84), .foregroundColor: color,
            .paragraphStyle: paragraph,
          ]))
    }
    // apps/mobile's chip artwork when bundled (release builds), else the SF Symbol stand-in.
    let asset = chip.iconAsset.isEmpty ? nil : UIImage(named: chip.iconAsset)
    let icon =
      asset.map { chip.tintsIcon ? $0.withTintColor(color, renderingMode: .alwaysOriginal) : $0 }
      ?? (chip.systemImage.isEmpty
        ? nil
        : UIImage(
          systemName: chip.systemImage,
          withConfiguration: UIImage.SymbolConfiguration(pointSize: font.pointSize * 0.8, weight: .medium)
        )?.withTintColor(color, renderingMode: .alwaysOriginal))
    let iconSide = font.pointSize
    let iconSlot: CGFloat = icon == nil ? 0 : iconSide * 1.25
    let padding: CGFloat = 4
    let height = ceil(font.ascender - font.descender)
    let chrome = padding * 2 + iconSlot
    let width = min(maximumWidth, ceil(chrome + label.size().width))
    let labelWidth = max(0, width - chrome)
    let format = UIGraphicsImageRendererFormat.preferred()
    format.opaque = false
    return UIGraphicsImageRenderer(size: CGSize(width: width, height: height), format: format)
      .image { _ in
        if let icon {
          let size = icon.size
          let scale = min(iconSide / max(size.width, 1), iconSide / max(size.height, 1), 1)
          let drawn = CGSize(width: size.width * scale, height: size.height * scale)
          icon.draw(
            in: CGRect(
              x: padding + (iconSide - drawn.width) / 2, y: (height - drawn.height) / 2,
              width: drawn.width, height: drawn.height))
        }
        label.draw(in: CGRect(x: padding + iconSlot, y: 0, width: labelWidth, height: height))
      }
  }

  private func baseAttributes() -> [NSAttributedString.Key: Any] {
    let font = UIFont.systemFont(ofSize: fontSize)
    let paragraph = NSMutableParagraphStyle()
    paragraph.minimumLineHeight = lineHeight
    paragraph.maximumLineHeight = lineHeight
    // TextKit puts extra line height above the ascender while UILabel centers the plain
    // placeholder in the line box; raising the baseline keeps typed text aligned with it.
    let baselineOffset = max(0, (lineHeight - font.lineHeight) / 2)
    return [
      .font: font, .foregroundColor: textColor,
      .paragraphStyle: paragraph,
      .baselineOffset: baselineOffset,
    ]
  }

  private func applyTypography() {
    let font = UIFont.systemFont(ofSize: fontSize)
    textView.font = font
    placeholderLabel.font = font
    if textView.markedTextRange == nil { textView.typingAttributes = baseAttributes() }
    lastContentSize = CGRect(x: -1, y: -1, width: -1, height: -1)
    applyPlaceholder()
  }

  private func renderedTokens() -> [ChipToken] {
    var rendered: [ChipToken] = []
    let storage = textView.textStorage
    storage.enumerateAttribute(.attachment, in: NSRange(location: 0, length: storage.length)) {
      value, _, _ in
      if let attachment = value as? ComposerTextAttachment { rendered.append(attachment.token) }
    }
    return rendered
  }

  // MARK: Selection

  private func sourceSelection() -> (Int, Int) {
    let range = textView.selectedRange
    return (
      textView.sourceOffset(forDisplayOffset: range.location),
      textView.sourceOffset(forDisplayOffset: NSMaxRange(range))
    )
  }

  private func displayRange(start: Int, end: Int) -> NSRange {
    let from = displayOffset(forSourceOffset: start)
    let to = displayOffset(forSourceOffset: max(start, end))
    return NSRange(location: from, length: max(0, to - from))
  }

  /// The display offset of a source offset; one inside a chip lands after it.
  private func displayOffset(forSourceOffset sourceOffset: Int) -> Int {
    let bounded = max(0, min((value as NSString).length, sourceOffset))
    var collapsed = 0
    for token in tokens {
      if token.end <= bounded {
        collapsed += token.end - token.start - 1
      } else if token.start < bounded {
        return token.start - collapsed + 1
      }
    }
    return bounded - collapsed
  }

  func currentState() -> ComposerEditorState {
    let selection = sourceSelection()
    return ComposerEditorState(
      text: textView.serializedText(), selectionStart: Double(selection.0),
      selectionEnd: Double(selection.1), documentId: documentId)
  }

  // MARK: UITextViewDelegate

  func textViewDidChange(_ textView: UITextView) {
    guard !isApplyingDocument else { return }
    let state = currentState()
    value = state.text
    // Edits move the chips after them; until JS answers, keep their offsets in step.
    tokens = renderedTokensWithOffsets()
    updatePlaceholderVisibility()
    revealSelectionAfterLayout()
    emitContentSizeIfNeeded()
    onChange?.callAndForget(state)
    if self.textView.markedTextRange == nil, let deferred = deferredChips {
      deferredChips = nil
      setChips(text: deferred.text, chips: deferred.chips)
    }
  }

  func textViewDidChangeSelection(_ textView: UITextView) {
    guard !isApplyingDocument else { return }
    if self.textView.markedTextRange == nil { self.textView.typingAttributes = baseAttributes() }
    // UIKit moves the selection before textViewDidChange runs; that change event carries it.
    guard self.textView.serializedText() == value else { return }
    onSelectionChange?.callAndForget(currentState())
  }

  func textView(
    _ textView: UITextView, shouldChangeTextIn range: NSRange, replacementText text: String
  ) -> Bool {
    if self.textView.markedTextRange == nil { self.textView.typingAttributes = baseAttributes() }
    return true
  }

  func textViewDidBeginEditing(_ textView: UITextView) {
    revealSelectionAfterLayout()
    onFocusChange?.callAndForget(true)
  }

  func textViewDidEndEditing(_ textView: UITextView) {
    onFocusChange?.callAndForget(false)
  }

  func textView(
    _ textView: UITextView, shouldInteractWith textAttachment: NSTextAttachment,
    in characterRange: NSRange, interaction: UITextItemInteraction
  ) -> Bool {
    // A chip is text context, not an image to save to the camera roll.
    !(textAttachment is ComposerTextAttachment)
  }

  private func renderedTokensWithOffsets() -> [ChipToken] {
    var result: [ChipToken] = []
    var offset = 0
    let prediction = textView.inlinePredictionRange
    let storage = textView.textStorage
    storage.enumerateAttribute(.attachment, in: NSRange(location: 0, length: storage.length)) {
      value, range, _ in
      if let attachment = value as? ComposerTextAttachment {
        let chip = attachment.token.chip
        let length = (chip.source as NSString).length
        let predicted = prediction.map { $0.location < range.location ? $0.length : 0 } ?? 0
        let start = offset - predicted
        result.append(
          ChipToken(
            chip: ComposerChip(
              source: chip.source, start: Double(start), end: Double(start + length),
              label: chip.label, detail: chip.detail, systemImage: chip.systemImage,
              iconAsset: chip.iconAsset, tintsIcon: chip.tintsIcon, color: chip.color)))
        offset += length
      } else {
        offset += range.length
      }
    }
    return result
  }

  // MARK: Drops

  func textDroppableView(
    _ textDroppableView: UIView & UITextDroppable, proposalForDrop drop: UITextDropRequest
  ) -> UITextDropProposal {
    guard textView.isEditable else { return UITextDropProposal(operation: .cancel) }
    guard droppedImageProviders(in: drop) != nil else { return drop.suggestedProposal }
    // The composer owns image drops so UIKit does not insert attachments the text can't carry.
    let proposal = UITextDropProposal(operation: .copy)
    proposal.dropAction = .insert
    proposal.dropPerformer = .delegate
    return proposal
  }

  func textDroppableView(
    _ textDroppableView: UIView & UITextDroppable, willPerformDrop drop: UITextDropRequest
  ) {
    guard textView.isEditable, let providers = droppedImageProviders(in: drop) else { return }
    textView.loadAttachments(from: providers)
  }

  private func droppedImageProviders(in drop: UITextDropRequest) -> [NSItemProvider]? {
    let providers = drop.dropSession.items.map(\.itemProvider)
    guard !providers.isEmpty,
      providers.allSatisfy({ $0.canLoadObject(ofClass: UIImage.self) })
    else { return nil }
    return providers
  }

  // MARK: Chips

  @objc private func openChip(_ recognizer: UITapGestureRecognizer) {
    guard let (index, attachment) = chipAttachment(at: recognizer.location(in: textView)) else {
      return
    }
    openChip(index: index, attachment: attachment)
  }

  private func openChip(index: Int, attachment: ComposerTextAttachment) {
    let start = textView.sourceOffset(forDisplayOffset: index)
    let length = (attachment.token.source as NSString).length
    onChipPress?.callAndForget(attachment.token.source, Double(start), Double(start + length))
  }

  private func chipAttachment(at point: CGPoint) -> (Int, ComposerTextAttachment)? {
    let containerPoint = CGPoint(
      x: point.x - textView.textContainerInset.left, y: point.y - textView.textContainerInset.top)
    let layout = textView.layoutManager
    let index = layout.characterIndex(
      for: containerPoint, in: textView.textContainer,
      fractionOfDistanceBetweenInsertionPoints: nil)
    guard index < textView.textStorage.length,
      let attachment = textView.textStorage.attribute(.attachment, at: index, effectiveRange: nil)
        as? ComposerTextAttachment
    else { return nil }
    let glyphs = layout.glyphRange(
      forCharacterRange: NSRange(location: index, length: 1), actualCharacterRange: nil)
    guard layout.boundingRect(forGlyphRange: glyphs, in: textView.textContainer)
      .contains(containerPoint)
    else { return nil }
    return (index, attachment)
  }

  func gestureRecognizer(
    _ gestureRecognizer: UIGestureRecognizer,
    shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
  ) -> Bool {
    true
  }

  override var accessibilityElements: [Any]? {
    get {
      var elements: [Any] = [textView]
      let layout = textView.layoutManager
      let storage = textView.textStorage
      storage.enumerateAttribute(.attachment, in: NSRange(location: 0, length: storage.length)) {
        value, range, _ in
        guard let attachment = value as? ComposerTextAttachment else { return }
        let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
        let rect = layout.boundingRect(forGlyphRange: glyphs, in: textView.textContainer)
          .offsetBy(dx: textView.textContainerInset.left, dy: textView.textContainerInset.top)
        guard rect.intersects(textView.bounds) else { return }
        let element = ChipAccessibilityElement(accessibilityContainer: self)
        element.accessibilityLabel = attachment.token.chip.label
        element.accessibilityTraits = .button
        element.accessibilityFrameInContainerSpace = textView.convert(rect, to: self)
        element.activate = { [weak self] in
          guard let self, range.location < self.textView.textStorage.length,
            self.textView.textStorage.attribute(.attachment, at: range.location, effectiveRange: nil)
              as? ComposerTextAttachment === attachment
          else { return false }
          self.openChip(index: range.location, attachment: attachment)
          return true
        }
        elements.append(element)
      }
      return elements
    }
    set { super.accessibilityElements = newValue }
  }

  // MARK: Layout

  override func layoutSubviews() {
    super.layoutSubviews()
    let previousSize = textView.bounds.size
    textView.frame = bounds
    if textView.isScrollEnabled, bounds.width > 0, bounds.height > 0,
      needsSelectionReveal || (previousSize != bounds.size && textView.isFirstResponder)
    {
      needsSelectionReveal = false
      textView.layoutIfNeeded()
      if let selection = textView.selectedTextRange, selection.isEmpty {
        textView.scrollRectToVisible(textView.caretRect(for: selection.end), animated: false)
      }
    }
    let inset = textView.textContainerInset
    let lineHeight = max(lineHeight, placeholderLabel.font.lineHeight)
    placeholderLabel.frame = CGRect(
      x: inset.left, y: inset.top, width: max(0, bounds.width - inset.left - inset.right),
      height: placeholderHint.isEmpty ? lineHeight : max(lineHeight, fittedPlaceholderSize().height))
    emitContentSizeIfNeeded()
  }

  private func revealSelectionAfterLayout() {
    needsSelectionReveal = true
    setNeedsLayout()
  }

  private func updatePlaceholderVisibility() {
    placeholderLabel.isHidden = !value.isEmpty
  }

  private func emitContentSizeIfNeeded() {
    guard bounds.width > 0 else { return }
    let inset = textView.textContainerInset
    let height: CGFloat
    let width: CGFloat
    if value.isEmpty && !placeholderHint.isEmpty {
      let fitted = fittedPlaceholderSize()
      height = max(lineHeight, ceil(fitted.height))
      width = height <= lineHeight + 0.5 ? ceil(fitted.width) : 0
    } else {
      // Fit independently of the current frame: with scrolling off, its height can clip lines.
      let fitted =
        textView.sizeThatFits(CGSize(width: bounds.width, height: .greatestFiniteMagnitude)).height
        - inset.top - inset.bottom
      height = max(lineHeight, ceil(fitted))
      width =
        height <= lineHeight + 0.5
        ? ceil(textView.layoutManager.usedRect(for: textView.textContainer).width) : 0
    }
    // x carries the editor's own width.
    let next = CGRect(x: bounds.width, y: 0, width: width, height: height)
    guard abs(next.width - lastContentSize.width) > 0.5
      || abs(next.height - lastContentSize.height) > 0.5
      || abs(next.minX - lastContentSize.minX) > 0.5
    else { return }
    lastContentSize = next
    onContentSizeChange?.callAndForget(
      Double(next.width), Double(next.height), Double(bounds.width))
  }
}

/// An outlined pill around `text`, like web's keyboard hint, as one unbreakable attachment.
private func composerHintPill(_ text: String, font: UIFont, color: UIColor) -> NSAttributedString {
  let label = NSAttributedString(
    string: text, attributes: [.font: font.withSize(round(font.pointSize * 0.8)), .foregroundColor: color])
  let textSize = label.size()
  let padding = CGSize(width: 7, height: 1)
  let size = CGSize(
    width: ceil(textSize.width) + 2 * padding.width, height: ceil(textSize.height) + 2 * padding.height)
  let image = UIGraphicsImageRenderer(size: size).image { _ in
    let outline = UIBezierPath(
      roundedRect: CGRect(origin: .zero, size: size).insetBy(dx: 0.5, dy: 0.5), cornerRadius: size.height / 2)
    color.withAlphaComponent(0.4).setStroke()
    outline.stroke()
    label.draw(at: CGPoint(x: padding.width, y: padding.height))
  }
  let attachment = NSTextAttachment(image: image)
  attachment.bounds = CGRect(x: 0, y: (font.capHeight - size.height) / 2, width: size.width, height: size.height)
  return NSAttributedString(attachment: attachment)
}
