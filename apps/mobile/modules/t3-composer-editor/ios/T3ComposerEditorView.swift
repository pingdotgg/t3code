import ExpoModulesCore
import UIKit
import UniformTypeIdentifiers

private struct ComposerTokenPayload: Decodable, Equatable {
  let type: String
  let source: String
  let label: String
  let iconUri: String?
  let accent: String?
  let tintsIcon: Bool?
  let detail: String?
  var start: Int
  var end: Int

  func rendersLike(_ other: Self) -> Bool {
    var moved = other
    moved.start = start
    moved.end = end
    // String == accepts canonically equivalent sources, but their UTF-16 lengths differ.
    return moved == self && source.utf16.elementsEqual(other.source.utf16)
  }
}

private struct ComposerSelectionPayload: Decodable, Equatable {
  let start: Int
  let end: Int
}

private struct ComposerControlledDocumentPayload: Decodable {
  let value: String
  let selection: ComposerSelectionPayload?
  let tokensJson: String
  let mostRecentEventCount: Int
  let isNativeEcho: Bool
  let dictationId: Int?
  let resetGeneration: Int
}

private struct ComposerThemePayload: Decodable {
  let text: String
  let placeholder: String
}

private enum ComposerEnterBehavior: String {
  case send
  case newline
}

private final class ComposerTextAttachment: NSTextAttachment {
  let token: ComposerTokenPayload
  var source: String { token.source }
  var label: String { token.label }

  private let ascender: CGFloat
  private let render: (CGFloat) -> UIImage
  private var renderedWidth: CGFloat = 0

  init(token: ComposerTokenPayload, ascender: CGFloat, render: @escaping (CGFloat) -> UIImage) {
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

private final class ComposerContextAccessibilityElement: UIAccessibilityElement {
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
           otherGestureRecognizer === navigation.interactiveContentPopGestureRecognizer { return true }
      }
      responder = current.next
    }
    return false
  }

  func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
    textView?.isFirstResponder == true
  }

  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
    true
  }
}

private final class ComposerTextView: UITextView {
  private static let pastedImageDirectoryName = "t3-composer-paste"
  private static let stalePastedImageAge: TimeInterval = 60 * 60
  private static let readOnlyActions = Set([
    "cut:",
    "delete:",
    "paste:",
    "redo:",
    "toggleBoldface:",
    "toggleItalics:",
    "toggleUnderline:",
    "undo:",
  ])

  var onPasteImages: (([String]) -> Void)?
  /// Change in how many pasted images are still loading: +n when a paste is accepted, -n once it settles.
  var onPasteImagesPending: ((Int) -> Void)?
  var imagePasteGeneration = 0
  var onPasteContext: (([String: String]) -> Void)?
  var onPasteText: ((String, NSRange) -> Void)?
  var clipboardFragment = ""
  var onSubmit: ((Bool) -> Void)?
  var isReadOnly = false
  var textPasteThresholdBytes = 0
  var maxInputChars = Int.max
  var enterBehavior: ComposerEnterBehavior = .send
  /// JS supplies the actual send outcomes so the iPad Command-hold HUD names the configured actions.
  var submitTitle = "Send Message"
  var alternateSubmitTitle = "Send Message"
  private var bypassTextPasteInterception = false
  private var isShowingInlinePrediction = false

  override var keyCommands: [UIKeyCommand]? {
    var commands = super.keyCommands ?? []
    guard !isReadOnly, markedTextRange == nil else { return commands }
    if enterBehavior == .send {
      let submitOnReturn = UIKeyCommand(
        input: "\r",
        modifierFlags: [],
        action: #selector(submitMessage(_:))
      )
      submitOnReturn.discoverabilityTitle = submitTitle
      submitOnReturn.wantsPriorityOverSystemBehavior = true
      commands.append(submitOnReturn)

      let submitAlternate = UIKeyCommand(
        input: "\r",
        modifierFlags: .command,
        action: #selector(submitMessageAlternate(_:))
      )
      submitAlternate.discoverabilityTitle = alternateSubmitTitle
      submitAlternate.wantsPriorityOverSystemBehavior = true
      commands.append(submitAlternate)

      let newline = UIKeyCommand(
        input: "\r",
        modifierFlags: .shift,
        action: #selector(insertNewline(_:))
      )
      newline.discoverabilityTitle = "New Line"
      newline.wantsPriorityOverSystemBehavior = true
      commands.append(newline)
    } else {
      let submit = UIKeyCommand(
        input: "\r",
        modifierFlags: .command,
        action: #selector(submitMessage(_:))
      )
      submit.discoverabilityTitle = submitTitle
      submit.wantsPriorityOverSystemBehavior = true
      commands.append(submit)

      let submitAlternate = UIKeyCommand(
        input: "\r",
        modifierFlags: [.command, .shift],
        action: #selector(submitMessageAlternate(_:))
      )
      submitAlternate.discoverabilityTitle = alternateSubmitTitle
      submitAlternate.wantsPriorityOverSystemBehavior = true
      commands.append(submitAlternate)
    }
    if textPasteThresholdBytes > 0 {
      let pasteAsText = UIKeyCommand(
        input: "v",
        modifierFlags: [.command, .shift],
        action: #selector(pasteInline(_:))
      )
      pasteAsText.discoverabilityTitle = "Paste as Text"
      pasteAsText.wantsPriorityOverSystemBehavior = true
      commands.append(pasteAsText)
    }
    return commands
  }

  @objc private func submitMessage(_ sender: UIKeyCommand) {
    guard !isReadOnly, markedTextRange == nil else { return }
    onSubmit?(false)
  }

  @objc private func submitMessageAlternate(_ sender: UIKeyCommand) {
    guard !isReadOnly, markedTextRange == nil else { return }
    onSubmit?(true)
  }

  @objc private func insertNewline(_ sender: UIKeyCommand) {
    guard !isReadOnly, markedTextRange == nil else { return }
    insertText("\n")
  }

  @objc private func pasteInline(_ sender: UIKeyCommand) {
    guard !isReadOnly else {
      return
    }
    bypassTextPasteInterception = true
    defer { bypassTextPasteInterception = false }
    paste(sender)
  }

  override func canPerformAction(_ action: Selector, withSender sender: Any?) -> Bool {
    if action == #selector(submitMessage(_:)) || action == #selector(insertNewline(_:)) {
      return isEditable && !isReadOnly && markedTextRange == nil
    }
    if isReadOnly && Self.readOnlyActions.contains(NSStringFromSelector(action)) {
      return false
    }
    if action == #selector(paste(_:)) {
      let pasteboard = UIPasteboard.general
      if pasteboard.hasImages ||
        pasteboard.itemProviders.contains(where: {
          $0.canLoadObject(ofClass: UIImage.self) || Self.pastedFileType(of: $0) != nil
        }) {
        return true
      }
    }
    return super.canPerformAction(action, withSender: sender)
  }

  override func canPaste(_ itemProviders: [NSItemProvider]) -> Bool {
    guard isEditable, !isReadOnly else { return false }
    // UIKit checks canPaste before forwarding a drag to UITextDropDelegate.
    if !itemProviders.isEmpty,
       itemProviders.allSatisfy({ $0.canLoadObject(ofClass: UIImage.self) }) {
      return true
    }
    return super.canPaste(itemProviders)
  }

  override func paste(itemProviders: [NSItemProvider]) {
    guard isEditable, !isReadOnly else { return }
    if !itemProviders.isEmpty,
       itemProviders.allSatisfy({ $0.canLoadObject(ofClass: UIImage.self) }) {
      loadAttachments(from: itemProviders)
      return
    }
    super.paste(itemProviders: itemProviders)
  }

  override func paste(_ sender: Any?) {
    guard !isReadOnly else {
      return
    }
    let pasteboard = UIPasteboard.general
    let context = T3ComposerClipboard.read()
    if !context["fragment", default: ""].isEmpty || context["html", default: ""].contains("data-t3-context-fragment=") {
      onPasteContext?(context)
      return
    }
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
      let urls = images.compactMap(Self.writeTemporaryImage)
      if !urls.isEmpty {
        onPasteImages?(urls)
        return
      }
    }
    // pasteboard.string is only the first item; super.paste inserts every text item.
    if !bypassTextPasteInterception,
       let text = pasteboard.strings?.joined(), shouldInterceptTextPaste(text) {
      onPasteText?(text, selectedRange)
      return
    }
    // read() sees only the first item; native paste keeps every item of a longer pasteboard.
    if !bypassTextPasteInterception, pasteboard.numberOfItems == 1,
       T3ComposerClipboard.hasThreadLink(context["text", default: ""]) {
      onPasteContext?(context)
      return
    }
    if let strings = pasteboard.strings, !strings.isEmpty,
       pasteIntoOpeningFence(strings.joined(separator: "\n")) {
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
          let endPos = position(from: beginningOfDocument, offset: end) else {
      return nil
    }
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
      ) else {
      return false
    }
    let lineAfter = nsText.substring(with: NSRange(location: end, length: lineEndIndex - end))
    guard let padded = Self.padOpeningFencePaste(
      lineBefore: lineBefore,
      lineAfter: lineAfter,
      pasted: pasted
    ),
      let replaceRange = textRange(start: start, end: end) else {
      return false
    }
    if shouldRedirectOpeningFenceOverflow(padded.padded) {
      onPasteText?(pasted, selectedRange)
      return true
    }
    replace(replaceRange, withText: padded.padded)
    selectedRange = NSRange(location: start + padded.cursorOffset, length: 0)
    return true
  }

  private func exceedsInputLimit(_ text: String) -> Bool {
    let pastedLength = (text as NSString).length
    // Chips occupy one display character but expand to their source in the
    // submitted message. Measure that source, including the replaced selection.
    let sourceLength = sourceOffset(forDisplayOffset: attributedText.length)
    let selectedLength = sourceOffset(forDisplayOffset: NSMaxRange(selectedRange)) -
      sourceOffset(forDisplayOffset: selectedRange.location)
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
    guard !isReadOnly else {
      return
    }
    guard selectedRange.length == 0, selectedRange.location > 0 else {
      super.deleteBackward()
      return
    }

    let previousOffset = selectedRange.location - 1
    if textStorage.attribute(.attachment, at: previousOffset, effectiveRange: nil)
      is ComposerTextAttachment {
      replaceDisplayRange(NSRange(location: previousOffset, length: 1))
      return
    }

    super.deleteBackward()
  }

  private func replaceDisplayRange(_ range: NSRange) {
    guard let start = position(from: beginningOfDocument, offset: range.location),
          let end = position(from: start, offset: range.length),
          let textRange = textRange(from: start, to: end) else {
      return
    }
    replace(textRange, withText: "")
  }

  func loadAttachments(from providers: [NSItemProvider]) {
    guard !providers.isEmpty else { return }
    let generation = imagePasteGeneration
    onPasteImagesPending?(providers.count)
    let group = DispatchGroup()
    let lock = NSLock()
    var images = [(data: Data, fileExtension: String)?](repeating: nil, count: providers.count)
    var files = [String?](repeating: nil, count: providers.count)

    for (index, provider) in providers.enumerated() {
      group.enter()
      if !provider.canLoadObject(ofClass: UIImage.self), let type = Self.pastedFileType(of: provider) {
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
        if provider.suggestedName == nil, provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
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
      // Re-encoding a photo as PNG inflates it several times and keeps only a GIF's first frame,
      // so pass the provider's own encoding through when it is one the attachment path reads.
      if let original = Self.passthroughImageType(of: provider) {
        _ = provider.loadDataRepresentation(forTypeIdentifier: original.type.identifier) { data, _ in
          if let data { store((data, original.fileExtension)) } else { loadPNG() }
        }
      } else {
        loadPNG()
      }
    }

    group.notify(queue: .main) { [weak self] in
      let discardFiles = {
        files.compactMap { $0.flatMap(URL.init(string:)) }.forEach { try? FileManager.default.removeItem(at: $0) }
      }
      guard let self, self.imagePasteGeneration == generation else {
        discardFiles()
        return
      }
      defer { self.onPasteImagesPending?(-providers.count) }
      guard !self.isReadOnly else {
        discardFiles()
        return
      }
      let urls = zip(images, files).compactMap { image, file in
        file ?? image.flatMap { Self.writeTemporaryImage($0.data, fileExtension: $0.fileExtension) }
      }
      if !urls.isEmpty {
        self.onPasteImages?(urls)
      }
    }
  }

  override func copy(_ sender: Any?) {
    guard selectedRange.length > 0 else {
      return super.copy(sender)
    }
    T3ComposerClipboard.write(text: serializedText(in: selectedRange), fragment: clipboardFragment)
  }

  override func cut(_ sender: Any?) {
    guard !isReadOnly else {
      return
    }
    guard isEditable, selectedRange.length > 0 else {
      return super.cut(sender)
    }
    copy(sender)
    replaceDisplayRange(selectedRange)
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

  private var inlinePredictionRange: NSRange? {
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
    guard range.length > 0 else {
      return ""
    }

    let source = NSMutableString()
    let nsString = attributedText.string as NSString
    var cursor = range.location
    let end = NSMaxRange(range)
    attributedText.enumerateAttribute(.attachment, in: range) { value, attachmentRange, _ in
      if attachmentRange.location > cursor {
        source.append(
          nsString.substring(
            with: NSRange(location: cursor, length: attachmentRange.location - cursor)
          )
        )
      }
      if let attachment = value as? ComposerTextAttachment {
        source.append(attachment.source)
      } else {
        source.append(nsString.substring(with: attachmentRange))
      }
      cursor = NSMaxRange(attachmentRange)
    }
    if cursor < end {
      source.append(nsString.substring(with: NSRange(location: cursor, length: end - cursor)))
    }
    return source as String
  }

  func sourceOffset(forDisplayOffset displayOffset: Int) -> Int {
    let boundedOffset = max(0, min(attributedText.length, displayOffset))
    if boundedOffset == 0 {
      return 0
    }

    var sourceOffset = 0
    let range = NSRange(location: 0, length: boundedOffset)
    attributedText.enumerateAttribute(.attachment, in: range) { value, attributeRange, _ in
      if let attachment = value as? ComposerTextAttachment {
        sourceOffset += (attachment.source as NSString).length
      } else {
        sourceOffset += attributeRange.length
      }
    }
    if let prediction = inlinePredictionRange, prediction.location < boundedOffset {
      sourceOffset -= min(boundedOffset, NSMaxRange(prediction)) - prediction.location
    }
    return sourceOffset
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
      [.text, .rtfd, .flatRTFD, .webArchive].contains { type.conforms(to: $0) } ||
        (type.conforms(to: .url) && !hasFileURL)
    }
    guard !isTextOrLink else { return nil }
    return types.first { $0.conforms(to: .data) && !$0.conforms(to: .url) }
  }

  /// JS reads the attachment's name back from `<uuid>-<name>`.
  /// A failed load or copy still returns the URL, so JS reports the missing file by name.
  private static func copyTemporaryFile(_ source: URL?, suggestedName: String?, type: UTType) -> String? {
    let sourceExtension = source?.pathExtension ?? ""
    let fileExtension = sourceExtension.isEmpty
      ? type.preferredFilenameExtension ?? ""
      : sourceExtension
    var name = (suggestedName ?? source?.lastPathComponent ?? "file").replacingOccurrences(of: "/", with: "-")
    if !fileExtension.isEmpty,
       (name as NSString).pathExtension.lowercased() != fileExtension.lowercased() {
      name += ".\(fileExtension)"
    }
    let prefix = "\(UUID().uuidString)-"
    // Keep the tail, which has the extension, within the 255-byte filename limit.
    while prefix.utf8.count + name.utf8.count > 255 {
      name.removeFirst()
    }
    guard let destination = try? temporaryPasteDirectory().appendingPathComponent(prefix + name) else {
      return nil
    }
    if let source, (try? FileManager.default.copyItem(at: source, to: destination)) != nil {
      // Copies keep the source's date, which the stale-file sweep reads.
      try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: destination.path)
    }
    return destination.absoluteString
  }

  private static func temporaryPasteDirectory() throws -> URL {
    let directory = FileManager.default.temporaryDirectory
      .appendingPathComponent(pastedImageDirectoryName, isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    removeStaleTemporaryImages(in: directory)
    return directory
  }

  private static func writeTemporaryImage(_ image: UIImage) -> String? {
    image.pngData().flatMap { writeTemporaryImage($0, fileExtension: "png") }
  }

  private static func writeTemporaryImage(_ data: Data, fileExtension: String) -> String? {
    do {
      let url = try temporaryPasteDirectory()
        .appendingPathComponent("\(UUID().uuidString).\(fileExtension)")
      try data.write(to: url, options: .atomic)
      return url.absoluteString
    } catch {
      return nil
    }
  }

  private static func removeStaleTemporaryImages(in directory: URL) {
    let cutoff = Date().addingTimeInterval(-stalePastedImageAge)
    guard let urls = try? FileManager.default.contentsOfDirectory(
      at: directory,
      includingPropertiesForKeys: [.contentModificationDateKey, .isRegularFileKey],
      options: [.skipsHiddenFiles]
    ) else {
      return
    }

    for url in urls {
      guard
        let values = try? url.resourceValues(
          forKeys: [.contentModificationDateKey, .isRegularFileKey]
        ),
        values.isRegularFile == true,
        let modifiedAt = values.contentModificationDate,
        modifiedAt < cutoff
      else {
        continue
      }
      try? FileManager.default.removeItem(at: url)
    }
  }
}

public final class T3ComposerEditorView: ExpoView, UITextViewDelegate, UITextDropDelegate, UIGestureRecognizerDelegate {
  // This view reads `layoutManager`, which otherwise swaps a live TextKit 2 view to
  // TextKit 1 mid-edit; that swap can leave typed text laid out but never drawn.
  private let textView = ComposerTextView(usingTextLayoutManager: false)
  private let placeholderLabel = UILabel()
  private var placeholder = ""
  private var placeholderHint = ""
  private var value = ""
  private var tokensJson = "[]"
  private var tokens: [ComposerTokenPayload] = []
  private var requestedSelection: ComposerSelectionPayload?
  private var theme = ComposerThemePayload(
    text: "#262626",
    placeholder: "#8e8e93"
  )
  private var fontFamily = "DMSans-Regular"
  private var fontSize: CGFloat = 14
  private var lineHeight: CGFloat = 20
  private var contentInsetVertical: CGFloat = 0
  private var shouldAutoFocus = false
  private var didAutoFocus = false
  private var isReadOnly = false
  private var isApplyingControlledValue = false
  private var nativeEventCount = 0
  private var dictationId = 0
  // Count of the latest intercepted paste, so a flush can tell whether JS has received it.
  private var lastPasteEventCount = 0
  private var hasControlledDocument = false
  private var resetGeneration = 0
  private var lastContentSize = CGSize.zero
  private var iconImages: [String: UIImage] = [:]
  private var pendingIconUris = Set<String>()
  private var tokensNeedRebuild = false
  private var hasDeferredForcedRebuild = false
  private var pendingContentOffset: CGPoint?
  private var needsSelectionReveal = false
  private var selectionBeforeFocusingTap: (selection: ComposerSelectionPayload, value: String)?

  let onComposerChange = EventDispatcher()
  let onComposerSelectionChange = EventDispatcher()
  let onComposerFocus = EventDispatcher()
  let onComposerBlur = EventDispatcher()
  let onComposerSubmit = EventDispatcher()
  let onComposerPasteImages = EventDispatcher()
  let onComposerPasteImagesPending = EventDispatcher()
  let onComposerContextPress = EventDispatcher()
  let onComposerPasteContext = EventDispatcher()
  let onComposerPasteText = EventDispatcher()
  let onComposerContentSizeChange = EventDispatcher()

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)

    clipsToBounds = true
    textView.clipsToBounds = true
    textView.delegate = self
    textView.textDropDelegate = self
    textView.backgroundColor = .clear
    textView.textContainerInset = .zero
    textView.textContainer.lineFragmentPadding = 0
    // Scrolling a long draft must not drag the keyboard away; the feed above owns that gesture.
    textView.keyboardDismissMode = .none
    textView.alwaysBounceVertical = false
    textView.showsVerticalScrollIndicator = true
    textView.adjustsFontForContentSizeCategory = true
    if #available(iOS 26.0, *) {
      // UIKit can attach a nearby bar's scroll edge effect to this text view; its backdrop
      // then draws over the typed text while the caret stays visible.
      let edges = [textView.topEdgeEffect, textView.leftEdgeEffect, textView.bottomEdgeEffect, textView.rightEdgeEffect]
      for edge in edges {
        edge.isHidden = true
      }
    }
    textView.onPasteImages = { [weak self] urls in
      guard let self else { return }
      self.onComposerPasteImages(["uris": urls, "resetGeneration": self.resetGeneration])
    }
    textView.onPasteImagesPending = { [weak self] delta in
      guard let self else { return }
      self.onComposerPasteImagesPending(["delta": delta, "resetGeneration": self.resetGeneration])
    }
    textView.onPasteContext = { [weak self] context in
      guard let self else { return }
      let selection = self.sourceSelection()
      self.nativeEventCount += 1
      self.lastPasteEventCount = self.nativeEventCount
      var payload: [String: Any] = context
      payload["value"] = self.textView.serializedText()
      payload["eventCount"] = self.nativeEventCount
      payload["resetGeneration"] = self.resetGeneration
      payload["dictationId"] = self.dictationId
      payload["selection"] = ["start": selection.start, "end": selection.end]
      self.onComposerPasteContext(payload)
    }
    textView.onPasteText = { [weak self] text, _ in
      guard let self else { return }
      let selection = self.sourceSelection()
      self.nativeEventCount += 1
      self.lastPasteEventCount = self.nativeEventCount
      self.onComposerPasteText([
        "value": self.textView.serializedText(),
        "eventCount": self.nativeEventCount,
        "resetGeneration": self.resetGeneration,
        "dictationId": self.dictationId,
        "text": text,
        "selection": ["start": selection.start, "end": selection.end],
      ])
    }
    textView.onSubmit = { [weak self] alternate in
      self?.onComposerSubmit(["alternate": alternate])
    }
    let contextTap = UITapGestureRecognizer(target: self, action: #selector(openContext(_:)))
    contextTap.cancelsTouchesInView = false
    contextTap.delegate = self
    textView.addGestureRecognizer(contextTap)
    textView.addGestureRecognizer(ComposerBackGestureBlocker(textView: textView))
    addSubview(textView)

    placeholderLabel.numberOfLines = 0
    placeholderLabel.adjustsFontForContentSizeCategory = true
    addSubview(placeholderLabel)
    applyTypography()
    applyTheme()
  }

  @objc private func openContext(_ recognizer: UITapGestureRecognizer) {
    guard let (index, attachment) = contextAttachment(at: recognizer.location(in: textView)) else {
      textView.becomeFirstResponder()
      if selectionBeforeFocusingTap != nil {
        // UIKit places the caret from its own tap recognizer during this same touch.
        DispatchQueue.main.async { [weak self] in
          self?.restoreSelectionBeforeFocusingTap()
        }
      }
      return
    }
    openContext(index: index, attachment: attachment)
  }

  private func openContext(index: Int, attachment: ComposerTextAttachment) {
    let start = textView.sourceOffset(forDisplayOffset: index)
    onComposerContextPress(["source": attachment.source, "start": start, "end": start + (attachment.source as NSString).length])
  }

  public override var accessibilityElements: [Any]? {
    get {
      var elements: [Any] = [textView]
      let layout = textView.layoutManager
      textView.textStorage.enumerateAttribute(.attachment, in: NSRange(location: 0, length: textView.textStorage.length)) { value, range, _ in
        guard let attachment = value as? ComposerTextAttachment else { return }
        let glyphRange = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
        let rect = layout.boundingRect(forGlyphRange: glyphRange, in: textView.textContainer)
          .offsetBy(dx: textView.textContainerInset.left, dy: textView.textContainerInset.top)
        guard rect.intersects(textView.bounds) else { return }
        let element = ComposerContextAccessibilityElement(accessibilityContainer: self)
        element.accessibilityLabel = attachment.label
        element.accessibilityTraits = .button
        element.accessibilityFrameInContainerSpace = textView.convert(rect, to: self)
        element.activate = { [weak self] in
          guard let self, range.location < self.textView.textStorage.length,
                self.textView.textStorage.attribute(.attachment, at: range.location, effectiveRange: nil) as? ComposerTextAttachment === attachment else { return false }
          self.openContext(index: range.location, attachment: attachment)
          return true
        }
        elements.append(element)
      }
      return elements
    }
    set { super.accessibilityElements = newValue }
  }

  public func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
    // The collapsed editor only shows the draft's first line, so a tap that expands an
    // overflowing draft returns to the caret it was left at instead of moving it there.
    let collapsedOverflow = !textView.isFirstResponder && !textView.isScrollEnabled && draftOverflowsBounds()
    selectionBeforeFocusingTap = collapsedOverflow ? (sourceSelection(), value) : nil
    return true
  }

  public func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
    true
  }

  public func textView(_ textView: UITextView, shouldInteractWith textAttachment: NSTextAttachment, in characterRange: NSRange, interaction: UITextItemInteraction) -> Bool {
    // A chip is text context, not an image to save to the camera roll.
    !(textAttachment is ComposerTextAttachment)
  }

  private func contextAttachment(at point: CGPoint) -> (Int, ComposerTextAttachment)? {
    let containerPoint = CGPoint(x: point.x - textView.textContainerInset.left, y: point.y - textView.textContainerInset.top)
    let layout = textView.layoutManager
    let index = layout.characterIndex(for: containerPoint, in: textView.textContainer, fractionOfDistanceBetweenInsertionPoints: nil)
    guard index < textView.textStorage.length,
          let attachment = textView.textStorage.attribute(.attachment, at: index, effectiveRange: nil) as? ComposerTextAttachment else { return nil }
    let glyphRange = layout.glyphRange(forCharacterRange: NSRange(location: index, length: 1), actualCharacterRange: nil)
    guard layout.boundingRect(forGlyphRange: glyphRange, in: textView.textContainer).contains(containerPoint) else { return nil }
    return (index, attachment)
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    let previousSize = textView.bounds.size
    textView.frame = bounds
    if textView.isScrollEnabled, bounds.width > 0, bounds.height > 0 {
      textView.layoutIfNeeded()
      if let offset = pendingContentOffset {
        let minY = -textView.adjustedContentInset.top
        let maxY = max(minY, textView.contentSize.height - bounds.height + textView.adjustedContentInset.bottom)
        textView.setContentOffset(CGPoint(x: offset.x, y: min(maxY, max(minY, offset.y))), animated: false)
        pendingContentOffset = nil
      }
      if needsSelectionReveal || (previousSize != bounds.size && textView.isFirstResponder) {
        needsSelectionReveal = false
        if let selection = textView.selectedTextRange {
          textView.scrollRectToVisible(textView.caretRect(for: selection.end), animated: false)
        }
      }
    }
    let placeholderX = textView.textContainerInset.left + textView.textContainer.lineFragmentPadding
    let placeholderY = textView.textContainerInset.top
    let lineHeight = max(lineHeight, placeholderLabel.font.lineHeight)
    placeholderLabel.frame = CGRect(
      x: placeholderX,
      y: placeholderY,
      width: placeholderWidth(),
      height: placeholderHint.isEmpty ? lineHeight : max(lineHeight, fittedPlaceholderSize().height)
    )
    emitContentSizeIfNeeded()
  }

  func setClipboardFragment(_ fragment: String) {
    textView.clipboardFragment = fragment
  }

  public override func didMoveToWindow() {
    super.didMoveToWindow()
    guard window != nil, shouldAutoFocus, !didAutoFocus else {
      return
    }
    didAutoFocus = true
    DispatchQueue.main.async { [weak self] in
      self?.textView.becomeFirstResponder()
    }
  }

  func setControlledDocumentJson(_ documentJson: String) {
    guard let document = decode(ComposerControlledDocumentPayload.self, from: documentJson) else {
      return
    }
    // A parent reset (a send clear) wins over native edits it could not see; JS drops their events
    // by generation, so the revision restarts where the parent last acknowledged.
    let isReset = document.resetGeneration > resetGeneration
    guard isReset || document.mostRecentEventCount >= nativeEventCount else {
      return
    }
    if isReset {
      resetGeneration = document.resetGeneration
      textView.imagePasteGeneration = resetGeneration
      // JS drops a paste from before the reset by generation, so the flush must not wait for it.
      lastPasteEventCount = 0
      endComposition()
    }
    // iOS destroys this view under display: none and mounts a fresh one while JS keeps its
    // revision and draft. Continue from them, or JS drops every event the new view sends.
    nativeEventCount = document.mostRecentEventCount
    if document.isNativeEcho && !isReset && hasControlledDocument && textView.serializedText() != document.value {
      return
    }
    // A transcript based on this revision includes the marked text. Commit it before rebuilding
    // so the next IME update cannot republish the pre-dictation document.
    if let id = document.dictationId, id != dictationId {
      endComposition()
    }
    dictationId = document.dictationId ?? 0
    hasControlledDocument = true
    if tokensJson != document.tokensJson {
      tokensJson = document.tokensJson
      let nextTokens = decode([ComposerTokenPayload].self, from: document.tokensJson) ?? []
      // Rebuild only when a chip on screen would look different: typing before a chip moves its
      // offsets, and Undo restores the chip it removed. A rebuild there makes iOS autocorrect
      // behind the caret, and replacing the text drops UIKit's Redo.
      tokensNeedRebuild = tokensNeedRebuild || !nextTokens.elementsEqual(renderedChipTokens(), by: { $0.rendersLike($1) })
      tokens = nextTokens
    }
    let previousSelection = sourceSelection()
    value = document.value
    requestedSelection = document.selection
    applyControlledDocument(force: tokensNeedRebuild)
    applyRequestedSelection()
    cancelFocusingTapRestoreIfSelectionMoved(from: previousSelection)
    if tokensMatchCurrentValue() {
      tokensNeedRebuild = false
    }
  }

  func setThemeJson(_ themeJson: String) {
    guard let nextTheme = decode(ComposerThemePayload.self, from: themeJson) else {
      return
    }
    theme = nextTheme
    applyTheme()
    applyControlledDocument(force: true)
  }

  func setPlaceholder(_ placeholder: String) {
    self.placeholder = placeholder
    applyPlaceholder()
  }

  func setPlaceholderHint(_ placeholderHint: String) {
    self.placeholderHint = placeholderHint
    applyPlaceholder()
  }

  // A hinted placeholder is an offer the user can take, so it wraps to show whole, and an empty
  // draft reports its size. A plain one stays on the first line.
  private func applyPlaceholder() {
    if placeholderHint.isEmpty {
      placeholderLabel.numberOfLines = 0
      placeholderLabel.text = placeholder
      textView.accessibilityLabel = placeholder
    } else {
      let color = UIColor(composerHex: theme.placeholder) ?? .placeholderText
      var attributes = baseAttributes()
      attributes[.foregroundColor] = color
      let text = NSMutableAttributedString(string: placeholder, attributes: attributes)
      text.append(NSAttributedString(string: "\u{2002}", attributes: attributes))
      let pill = NSMutableAttributedString(
        attributedString: composerHintPill(placeholderHint, font: placeholderLabel.font, color: color))
      pill.addAttributes(attributes, range: NSRange(location: 0, length: pill.length))
      text.append(pill)
      placeholderLabel.numberOfLines = 4
      placeholderLabel.lineBreakMode = .byTruncatingTail
      placeholderLabel.attributedText = text
      textView.accessibilityLabel = placeholder + ", " + placeholderHint
    }
    setNeedsLayout()
  }

  private func placeholderWidth() -> CGFloat {
    max(
      0,
      bounds.width - 2 * textView.textContainer.lineFragmentPadding -
        textView.textContainerInset.left - textView.textContainerInset.right
    )
  }

  private func fittedPlaceholderSize() -> CGSize {
    placeholderLabel.sizeThatFits(CGSize(width: placeholderWidth(), height: .greatestFiniteMagnitude))
  }

  func setFontFamily(_ fontFamily: String) {
    self.fontFamily = fontFamily
    applyTypography()
    applyControlledDocument(force: true)
  }

  func setFontSize(_ fontSize: CGFloat) {
    self.fontSize = fontSize
    applyTypography()
    applyControlledDocument(force: true)
  }

  func setLineHeight(_ lineHeight: CGFloat) {
    self.lineHeight = lineHeight
    applyTypography()
    applyControlledDocument(force: true)
  }

  func setContentInsetVertical(_ contentInsetVertical: CGFloat) {
    self.contentInsetVertical = contentInsetVertical
    textView.textContainerInset = UIEdgeInsets(
      top: contentInsetVertical,
      left: 0,
      bottom: contentInsetVertical,
      right: 0
    )
    setNeedsLayout()
  }

  func setEditable(_ editable: Bool) {
    textView.isEditable = editable
  }

  func setReadOnly(_ readOnly: Bool) {
    isReadOnly = readOnly
    textView.isReadOnly = readOnly
  }

  func setScrollEnabled(_ scrollEnabled: Bool) {
    guard textView.isScrollEnabled != scrollEnabled else { return }
    if !scrollEnabled {
      // Disabling scrolling discards UITextView's offset. Restore it after
      // expansion has laid out the text, regardless of prop update order.
      pendingContentOffset = pendingContentOffset ?? textView.contentOffset
    }
    textView.isScrollEnabled = scrollEnabled
    if scrollEnabled {
      revealSelectionAfterLayout()
    }
  }

  func setAutoFocus(_ autoFocus: Bool) {
    shouldAutoFocus = autoFocus
  }

  func setAutoCorrect(_ autoCorrect: Bool) {
    textView.autocorrectionType = autoCorrect ? .yes : .no
  }

  func setSpellCheck(_ spellCheck: Bool) {
    textView.spellCheckingType = spellCheck ? .yes : .no
  }

  func setEnterBehavior(_ behavior: String) {
    textView.enterBehavior = ComposerEnterBehavior(rawValue: behavior) ?? .send
  }

  func setSubmitTitle(_ title: String) {
    textView.submitTitle = title
  }

  func setAlternateSubmitTitle(_ title: String) {
    textView.alternateSubmitTitle = title
  }

  func setTextPasteThresholdBytes(_ threshold: Int) {
    textView.textPasteThresholdBytes = threshold
  }

  func setMaxInputChars(_ maxInputChars: Int) {
    textView.maxInputChars = maxInputChars
  }

  func focusEditor() {
    textView.becomeFirstResponder()
  }

  func blurEditor() {
    textView.resignFirstResponder()
  }

  func readState() -> [String: Any] {
    let selection = sourceSelection()
    return [
      "value": value,
      "selection": ["start": selection.start, "end": selection.end],
      "eventCount": nativeEventCount,
      "resetGeneration": resetGeneration,
      "dictationId": dictationId,
      "pasteEventCount": lastPasteEventCount,
    ]
  }

  func setSelection(start: Int, end: Int) {
    let previousSelection = sourceSelection()
    requestedSelection = ComposerSelectionPayload(start: start, end: end)
    applyRequestedSelection()
    cancelFocusingTapRestoreIfSelectionMoved(from: previousSelection)
  }

  public func textViewDidChange(_ textView: UITextView) {
    emitTextChange()
  }

  public func textViewDidChangeSelection(_ textView: UITextView) {
    guard !isApplyingControlledValue else {
      return
    }
    restoreBaseTypingAttributes()
    // UIKit moves the selection before textViewDidChange runs. Emitting here
    // would pair the post-edit text with a pre-edit revision counter, so let
    // the change event that follows carry both; only pure caret moves emit.
    guard self.textView.serializedText() == value else {
      return
    }
    emitSelection()
  }

  public func textView(
    _ textView: UITextView,
    shouldChangeTextIn range: NSRange,
    replacementText text: String
  ) -> Bool {
    restoreBaseTypingAttributes()
    return !isReadOnly
  }

  public func textDroppableView(
    _ textDroppableView: UIView & UITextDroppable,
    proposalForDrop drop: UITextDropRequest
  ) -> UITextDropProposal {
    guard !isReadOnly else {
      return UITextDropProposal(operation: .cancel)
    }
    guard droppedImageProviders(in: drop) != nil else {
      return drop.suggestedProposal
    }

    // The composer owns image drops so UIKit does not insert NSTextAttachments
    // that the controlled plain-text value cannot represent.
    let proposal = UITextDropProposal(operation: .copy)
    proposal.dropAction = .insert
    proposal.dropPerformer = .delegate
    return proposal
  }

  public func textDroppableView(
    _ textDroppableView: UIView & UITextDroppable,
    willPerformDrop drop: UITextDropRequest
  ) {
    guard !isReadOnly else {
      return
    }
    guard let imageProviders = droppedImageProviders(in: drop) else {
      return
    }
    textView.loadAttachments(from: imageProviders)
  }

  private func droppedImageProviders(in drop: UITextDropRequest) -> [NSItemProvider]? {
    let providers = drop.dropSession.items.map(\.itemProvider)
    guard !providers.isEmpty,
          providers.allSatisfy({ $0.canLoadObject(ofClass: UIImage.self) }) else {
      return nil
    }
    return providers
  }

  public func textViewDidBeginEditing(_ textView: UITextView) {
    revealSelectionAfterLayout()
    onComposerFocus()
  }

  public func textViewDidEndEditing(_ textView: UITextView) {
    onComposerBlur()
  }

  private func applyControlledDocument(force: Bool = false) {
    // Rebuilding the attributed string tears down an active IME composition.
    // Skip while marked text exists; committing the composition sends a new
    // value from JS, and that update rebuilds, keeping any skipped force.
    if textView.markedTextRange != nil {
      hasDeferredForcedRebuild = hasDeferredForcedRebuild || force
      updatePlaceholderVisibility()
      return
    }
    let shouldForce = force || hasDeferredForcedRebuild
    let currentSource = textView.serializedText()
    guard shouldForce || currentSource != value || !documentMatchesExpectedTokens() else {
      updatePlaceholderVisibility()
      return
    }
    hasDeferredForcedRebuild = false

    let previousSelection = sourceSelection()
    if textView.isScrollEnabled {
      pendingContentOffset = pendingContentOffset ?? textView.contentOffset
    }
    isApplyingControlledValue = true
    textView.attributedText = makeAttributedDocument()
    let targetSelection = requestedSelection ?? previousSelection
    requestedSelection = nil
    textView.selectedRange = displayRange(for: targetSelection)
    restoreBaseTypingAttributes()
    isApplyingControlledValue = false
    if currentSource != value || previousSelection.start != targetSelection.start || previousSelection.end != targetSelection.end {
      revealSelectionAfterLayout()
    } else {
      setNeedsLayout()
    }
    updatePlaceholderVisibility()
    emitContentSizeIfNeeded()
  }

  private func endComposition() {
    guard textView.markedTextRange != nil else {
      return
    }
    isApplyingControlledValue = true
    textView.unmarkText()
    isApplyingControlledValue = false
  }

  private func makeAttributedDocument() -> NSAttributedString {
    let result = NSMutableAttributedString()
    let source = value as NSString
    var cursor = 0
    let validTokens = tokens.filter {
      $0.start >= cursor &&
        $0.end > $0.start &&
        $0.end <= source.length &&
        source.substring(with: NSRange(location: $0.start, length: $0.end - $0.start)) == $0.source
    }

    for token in validTokens {
      if token.start < cursor {
        continue
      }
      if token.start > cursor {
        appendPlainText(
          source.substring(with: NSRange(location: cursor, length: token.start - cursor)),
          to: result
        )
      }
      result.append(makeAttachmentString(token))
      cursor = token.end
    }
    if cursor < source.length {
      appendPlainText(
        source.substring(with: NSRange(location: cursor, length: source.length - cursor)),
        to: result
      )
    }
    return result
  }

  private func appendPlainText(_ text: String, to result: NSMutableAttributedString) {
    result.append(NSAttributedString(string: text, attributes: baseAttributes()))
  }

  private func makeAttachmentString(_ token: ComposerTokenPayload) -> NSAttributedString {
    let color = token.accent.flatMap { UIColor(composerHex: $0) }
      ?? UIColor(composerHex: theme.text) ?? .label
    let chipFont = (fontFamily.hasPrefix("DMSans") ? UIFont(name: "DMSans-Medium", size: fontSize) : nil)
      ?? UIFont.systemFont(ofSize: fontSize, weight: .medium)
    let icon = token.iconUri.flatMap(iconImage(for:)).map {
      token.tintsIcon == true ? Self.tinted($0, color: color) : $0
    }
    let attachment = ComposerTextAttachment(token: token, ascender: chipFont.ascender) { width in
      Self.renderChip(token, icon: icon, color: color, font: chipFont, maximumWidth: width)
    }
    let attributedAttachment = NSMutableAttributedString(attachment: attachment)
    attributedAttachment.addAttributes(
      baseAttributes(),
      range: NSRange(location: 0, length: attributedAttachment.length)
    )
    return attributedAttachment
  }

  private static func renderChip(
    _ token: ComposerTokenPayload,
    icon: UIImage?,
    color: UIColor,
    font: UIFont,
    maximumWidth: CGFloat
  ) -> UIImage {
    let paragraph = NSMutableParagraphStyle()
    paragraph.alignment = .left
    paragraph.lineBreakMode = .byTruncatingMiddle
    let attributedLabel = NSMutableAttributedString(
      string: token.label,
      attributes: [.font: font, .foregroundColor: color, .paragraphStyle: paragraph]
    )
    // The size reads as metadata, not part of the name, so it renders a step down from the
    // label the way the web chip does.
    if let detail = token.detail, !detail.isEmpty {
      let detailFont = font.withSize(font.pointSize * 0.84)
      attributedLabel.append(
        NSAttributedString(
          string: " \(detail)",
          attributes: [.font: detailFont, .foregroundColor: color, .paragraphStyle: paragraph]
        )
      )
    }
    let iconSide = font.pointSize
    let iconSlot: CGFloat = icon == nil ? 0 : iconSide * 1.25
    let padding: CGFloat = 5
    let height = ceil(font.ascender - font.descender)
    let chrome = padding * 2 + iconSlot
    let width = min(maximumWidth, ceil(chrome + attributedLabel.size().width))
    let labelWidth = max(0, width - chrome)
    let format = UIGraphicsImageRendererFormat.preferred()
    format.opaque = false
    let renderer = UIGraphicsImageRenderer(size: CGSize(width: width, height: height), format: format)
    return renderer.image { _ in
      if let icon {
        icon.draw(
          in: CGRect(x: padding, y: (height - iconSide) / 2, width: iconSide, height: iconSide)
        )
      }
      // Exactly the measured width: a spare pixel here would let a capped label draw past
      // the cap instead of truncating inside it.
      attributedLabel.draw(
        in: CGRect(x: padding + iconSlot, y: 0, width: labelWidth, height: height)
      )
    }
  }

  private static func tinted(_ image: UIImage, color: UIColor) -> UIImage {
    let format = UIGraphicsImageRendererFormat.preferred()
    format.scale = image.scale
    format.opaque = false
    return UIGraphicsImageRenderer(size: image.size, format: format).image { _ in
      color.setFill()
      UIRectFill(CGRect(origin: .zero, size: image.size))
      image.draw(at: .zero, blendMode: .destinationIn, alpha: 1)
    }
  }

  private func iconImage(for uri: String) -> UIImage? {
    if let image = iconImages[uri] {
      return image
    }
    guard !pendingIconUris.contains(uri), let url = URL(string: uri) else {
      return nil
    }

    if url.isFileURL, let image = UIImage(contentsOfFile: url.path) {
      iconImages[uri] = image
      return image
    }

    pendingIconUris.insert(uri)
    URLSession.shared.dataTask(with: url) { [weak self] data, _, _ in
      guard let self, let data, let image = UIImage(data: data) else {
        DispatchQueue.main.async {
          self?.pendingIconUris.remove(uri)
        }
        return
      }
      DispatchQueue.main.async {
        self.pendingIconUris.remove(uri)
        self.iconImages[uri] = image
        self.applyControlledDocument(force: true)
      }
    }.resume()
    return nil
  }

  private func baseAttributes() -> [NSAttributedString.Key: Any] {
    let font = UIFont(name: fontFamily, size: fontSize)
      ?? UIFont.systemFont(ofSize: fontSize)
    let paragraph = NSMutableParagraphStyle()
    paragraph.minimumLineHeight = lineHeight
    paragraph.maximumLineHeight = lineHeight
    // TextKit puts extra line height above the ascender while UILabel centers the plain
    // placeholder in the line box; raising the baseline keeps typed text aligned with it.
    let baselineOffset = max(0, (lineHeight - font.lineHeight) / 2)
    return [
      .font: font,
      .foregroundColor: UIColor(composerHex: theme.text) ?? .label,
      .paragraphStyle: paragraph,
      .baselineOffset: baselineOffset,
    ]
  }

  private func applyTypography() {
    let font = UIFont(name: fontFamily, size: fontSize)
      ?? UIFont.systemFont(ofSize: fontSize)
    textView.font = font
    restoreBaseTypingAttributes()
    placeholderLabel.font = font
    applyPlaceholder()
  }

  private func restoreBaseTypingAttributes() {
    guard textView.markedTextRange == nil else {
      return
    }
    textView.typingAttributes = baseAttributes()
  }

  private func applyTheme() {
    textView.textColor = UIColor(composerHex: theme.text) ?? .label
    placeholderLabel.textColor = UIColor(composerHex: theme.placeholder) ?? .placeholderText
    applyPlaceholder()
    tintColor = UIColor.systemBlue
  }

  private func emitTextChange() {
    guard !isApplyingControlledValue else {
      return
    }
    value = textView.serializedText()
    revealSelectionAfterLayout()
    let selection = sourceSelection()
    nativeEventCount += 1
    onComposerChange([
      "value": value,
      "selection": ["start": selection.start, "end": selection.end],
      "eventCount": nativeEventCount,
      "resetGeneration": resetGeneration,
      "dictationId": dictationId,
    ])
    updatePlaceholderVisibility()
    emitContentSizeIfNeeded()
  }

  private func emitSelection() {
    // Caret moves advance the revision counter like text edits do: a
    // controlled payload computed before this move is stale and must fail the
    // revision guard instead of yanking the caret back mid-typing.
    let currentValue = textView.serializedText()
    let selection = sourceSelection()
    nativeEventCount += 1
    onComposerSelectionChange([
      "value": currentValue,
      "selection": ["start": selection.start, "end": selection.end],
      "eventCount": nativeEventCount,
      "resetGeneration": resetGeneration,
      "dictationId": dictationId,
    ])
  }

  private func sourceSelection() -> ComposerSelectionPayload {
    ComposerSelectionPayload(
      start: textView.sourceOffset(forDisplayOffset: textView.selectedRange.location),
      end: textView.sourceOffset(forDisplayOffset: NSMaxRange(textView.selectedRange))
    )
  }

  private func displayRange(for selection: ComposerSelectionPayload) -> NSRange {
    let start = displayOffset(forSourceOffset: selection.start)
    let end = displayOffset(forSourceOffset: selection.end)
    return NSRange(location: start, length: max(0, end - start))
  }

  private func displayOffset(forSourceOffset sourceOffset: Int) -> Int {
    let boundedOffset = max(0, min((value as NSString).length, sourceOffset))
    var collapsedLength = 0
    for token in tokens where token.end <= boundedOffset {
      collapsedLength += max(0, token.end - token.start - 1)
    }
    if let token = tokens.first(where: { $0.start < boundedOffset && boundedOffset < $0.end }) {
      return token.start - collapsedLength + 1
    }
    return boundedOffset - collapsedLength
  }

  private func applyRequestedSelection() {
    guard let requestedSelection else {
      return
    }
    let nextRange = displayRange(for: requestedSelection)
    guard nextRange.location <= textView.attributedText.length,
          NSMaxRange(nextRange) <= textView.attributedText.length else {
      return
    }
    self.requestedSelection = nil
    // Programmatically assigning selectedRange resets the keyboard's
    // autocorrect and predictive-text context even when the range is
    // unchanged, so a no-op assignment must be skipped.
    guard !NSEqualRanges(nextRange, textView.selectedRange) else {
      return
    }
    isApplyingControlledValue = true
    textView.selectedRange = nextRange
    isApplyingControlledValue = false
    revealSelectionAfterLayout()
  }

  private func restoreSelectionBeforeFocusingTap() {
    guard let snapshot = selectionBeforeFocusingTap else {
      return
    }
    selectionBeforeFocusingTap = nil
    // A draft that changed during the touch, such as a transcript landing, owns the caret now.
    guard textView.isFirstResponder, textView.markedTextRange == nil, value == snapshot.value else {
      return
    }
    let range = displayRange(for: snapshot.selection)
    guard !NSEqualRanges(range, textView.selectedRange) else {
      return
    }
    textView.selectedRange = range
    revealSelectionAfterLayout()
  }

  private func cancelFocusingTapRestoreIfSelectionMoved(from previousSelection: ComposerSelectionPayload) {
    if sourceSelection() != previousSelection {
      selectionBeforeFocusingTap = nil
    }
  }

  private func draftOverflowsBounds() -> Bool {
    let size = textView.sizeThatFits(CGSize(width: textView.bounds.width, height: .greatestFiniteMagnitude))
    return size.height > textView.bounds.height + 1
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
    let measuredHeight: CGFloat
    let width: CGFloat
    if value.isEmpty && !placeholderHint.isEmpty {
      let fitted = fittedPlaceholderSize()
      measuredHeight = min(lineHeight * 4, max(lineHeight, fitted.height))
      width = fitted.width
    } else {
      // Fit independently of the animated viewport: when scrolling is disabled,
      // its current height can clip TextKit's laid-out line fragments.
      let fittedHeight = textView.sizeThatFits(CGSize(width: bounds.width, height: .greatestFiniteMagnitude)).height
        - textView.textContainerInset.top - textView.textContainerInset.bottom
      // Stacked marks (Thai tone over vowel) fit a few points past the fixed line height,
      // so anything under 1.5 lines is one line, matching useCompactComposerEditor.
      let isSingleLine = fittedHeight < lineHeight * 1.5
      measuredHeight = isSingleLine ? lineHeight : min(lineHeight * 4, fittedHeight)
      width = isSingleLine
        ? textView.layoutManager.usedRect(for: textView.textContainer).width
        : 0
    }
    let nextSize = CGSize(width: ceil(width), height: ceil(measuredHeight))
    guard abs(nextSize.width - lastContentSize.width) > 0.5 ||
      abs(nextSize.height - lastContentSize.height) > 0.5 else {
      return
    }
    lastContentSize = nextSize
    onComposerContentSizeChange(["width": nextSize.width, "height": nextSize.height])
  }

  private func decode<T: Decodable>(_ type: T.Type, from json: String) -> T? {
    guard let data = json.data(using: .utf8) else {
      return nil
    }
    return try? JSONDecoder().decode(type, from: data)
  }

  private func tokensMatchCurrentValue() -> Bool {
    let source = value as NSString
    return tokens.allSatisfy {
      $0.start >= 0 &&
        $0.end > $0.start &&
        $0.end <= source.length &&
        source.substring(with: NSRange(location: $0.start, length: $0.end - $0.start)) == $0.source
    }
  }

  private func renderedChipTokens() -> [ComposerTokenPayload] {
    var rendered: [ComposerTokenPayload] = []
    textView.textStorage.enumerateAttribute(
      .attachment,
      in: NSRange(location: 0, length: textView.textStorage.length)
    ) { value, _, _ in
      if let attachment = value as? ComposerTextAttachment {
        rendered.append(attachment.token)
      }
    }
    return rendered
  }

  private func documentMatchesExpectedTokens() -> Bool {
    let source = value as NSString
    let expectedChips = tokens.compactMap { token -> (Int, String)? in
      guard token.start >= 0,
            token.end > token.start,
            token.end <= source.length,
            source.substring(
              with: NSRange(location: token.start, length: token.end - token.start)
            ) == token.source else {
        return nil
      }
      return (token.start, token.source)
    }
    var renderedChips: [(Int, String)] = []
    var sourceOffset = 0
    textView.attributedText.enumerateAttribute(
      .attachment,
      in: NSRange(location: 0, length: textView.attributedText.length)
    ) { value, range, _ in
      if let attachment = value as? ComposerTextAttachment {
        renderedChips.append((sourceOffset, attachment.source))
        sourceOffset += (attachment.source as NSString).length
      } else {
        sourceOffset += range.length
      }
    }
    return renderedChips.elementsEqual(expectedChips, by: ==)
  }
}

private extension UIColor {
  convenience init?(composerHex hex: String?) {
    guard var value = hex?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else {
      return nil
    }
    if value.hasPrefix("#") {
      value.removeFirst()
    }
    guard value.count == 6 || value.count == 8,
          let raw = UInt64(value, radix: 16) else {
      return nil
    }
    if value.count == 8 {
      self.init(
        red: CGFloat((raw >> 24) & 0xff) / 255,
        green: CGFloat((raw >> 16) & 0xff) / 255,
        blue: CGFloat((raw >> 8) & 0xff) / 255,
        alpha: CGFloat(raw & 0xff) / 255
      )
    } else {
      self.init(
        red: CGFloat((raw >> 16) & 0xff) / 255,
        green: CGFloat((raw >> 8) & 0xff) / 255,
        blue: CGFloat(raw & 0xff) / 255,
        alpha: 1
      )
    }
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
