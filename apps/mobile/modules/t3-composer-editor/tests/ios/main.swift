import UniformTypeIdentifiers
import UIKit

func check(_ passed: Bool, _ message: String) {
  if !passed {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(1)
  }
}

extension T3ComposerEditorView {
  var editor: UITextView { textView }
  var text: String { textView.serializedText() }
  func chip(at location: Int) -> NSTextAttachment? {
    textView.textStorage.attribute(.attachment, at: location, effectiveRange: nil) as? NSTextAttachment
  }
}

func document(_ value: String, revision: Int, resetGeneration: Int = 0, isNativeEcho: Bool = false, tokensJson: String = "[]", dictationId: Int? = nil) -> String {
  var payload: [String: Any] = [
    "value": value,
    "selection": NSNull(),
    "tokensJson": tokensJson,
    "mostRecentEventCount": revision,
    "isNativeEcho": isNativeEcho,
    "resetGeneration": resetGeneration,
  ]
  payload["dictationId"] = dictationId
  return String(data: try! JSONSerialization.data(withJSONObject: payload), encoding: .utf8)!
}

func replace(_ view: T3ComposerEditorView, _ target: String, with replacement: String) {
  let editor = view.editor
  let location = (editor.text as NSString).range(of: target).location
  let start = editor.position(from: editor.beginningOfDocument, offset: location)!
  let end = editor.position(from: start, offset: (target as NSString).length)!
  editor.replace(editor.textRange(from: start, to: end)!, withText: replacement)
}

func mention(_ label: String, at start: Int, source: String = "@README.md") -> String {
  #"[{"type":"mention","source":"\#(source)","label":"\#(label)","start":\#(start),"end":\#(start + source.utf16.count)}]"#
}

func makeEditor(_ value: String, tokensJson: String = "[]") -> T3ComposerEditorView {
  let view = T3ComposerEditorView()
  view.frame = CGRect(x: 0, y: 0, width: 320, height: 200)
  view.setControlledDocumentJson(document(value, revision: 0, tokensJson: tokensJson))
  check(view.text == value, "Initial controlled value was not applied")
  return view
}

// The stack's back gesture waits on drags in the composer, and only while it has focus.
do {
  let view = makeEditor("hello")
  let screen = UIViewController()
  let navigation = UINavigationController(rootViewController: screen)
  screen.view.addSubview(view)
  navigation.view.addSubview(screen.view)
  let blocker = view.editor.gestureRecognizers?.first { $0 is ComposerBackGestureBlocker }
  check(blocker != nil, "The composer must install its back-gesture blocker")
  check(blocker!.shouldBeRequiredToFail(by: navigation.interactivePopGestureRecognizer!),
        "The edge back gesture must wait for drags in the composer")
  check(blocker!.delegate?.gestureRecognizerShouldBegin?(blocker!) == false,
        "An unfocused composer must not hold back the back gesture")
}

// The grey inline prediction shows in the editor but is not part of the draft until it is accepted.
do {
  let view = makeEditor("In the grand sch")
  view.editor.selectedRange = NSRange(location: 16, length: 0)
  let prediction = NSAttributedString(string: "eme of", attributes: [.foregroundColor: UIColor.systemGray])
  view.editor.setAttributedMarkedText(prediction, selectedRange: NSRange(location: 0, length: 0))
  check(view.editor.text == "In the grand scheme of", "The prediction must stay visible: \(view.editor.text!)")
  let state = view.readState()
  check(state["value"] as? String == "In the grand sch", "The draft included an unaccepted prediction: \(state["value"]!)")
  check(state["selection"] as? [String: Int] == ["start": 16, "end": 16], "The caret must stay after the typed text")
  let revision = state["eventCount"] as! Int
  view.setControlledDocumentJson(document("In the grand sch", revision: revision, isNativeEcho: true))
  check(view.editor.text == "In the grand scheme of", "An echo of the draft removed the prediction")
  view.editor.unmarkText()
  view.textViewDidChange(view.editor)
  check(view.readState()["value"] as? String == "In the grand scheme of", "An accepted prediction must join the draft")

  view.editor.setAttributedMarkedText(prediction, selectedRange: NSRange(location: 0, length: 0))
  view.setControlledDocumentJson(document("", revision: view.readState()["eventCount"] as! Int, resetGeneration: 1))
  check(view.editor.text == "", "Send clear left the prediction behind: \(view.editor.text!)")
}

// A composition is typed text, so it stays in the draft even with the caret at its start.
do {
  let view = makeEditor("hello ")
  view.editor.selectedRange = NSRange(location: 6, length: 0)
  let composition = NSAttributedString(string: "にほ", attributes: [.underlineStyle: NSUnderlineStyle.single.rawValue])
  view.editor.setAttributedMarkedText(composition, selectedRange: NSRange(location: 0, length: 0))
  check(view.readState()["value"] as? String == "hello にほ", "The draft lost a composition")
}
print("Inline predictions stay out of the draft: passed")

// A send clears the draft after an autocorrection the parent had not received yet.
do {
  let view = makeEditor("hello wrold")
  replace(view, "wrold", with: "world")
  let corrected = view.onComposerChange.payloads.last
  check(corrected?["value"] as? String == "hello world", "Autocorrection did not emit a change")
  check(corrected?["eventCount"] as? Int == 1, "Autocorrection did not advance the native revision")
  view.setControlledDocumentJson(document("", revision: 0, resetGeneration: 1))
  check(view.text == "", "Send clear lost to an autocorrection the parent had not seen: \(view.text)")
  check(corrected?["resetGeneration"] as? Int == 0, "Pre-clear native event must carry the old reset generation")
  view.editor.insertText("n")
  let typed = view.onComposerChange.payloads.last
  check(typed?["value"] as? String == "n", "Typing after the clear did not start from empty")
  check(typed?["resetGeneration"] as? Int == 1, "Typing after the clear must carry the new reset generation")
  check(typed?["eventCount"] as? Int == 1, "Typing after the clear must follow the parent's revision")
}

// An attachment-only send can reset an empty JS draft before a native keystroke is delivered.
do {
  let view = makeEditor("")
  view.editor.insertText("x")
  view.setControlledDocumentJson(document("", revision: 0, resetGeneration: 1, isNativeEcho: true))
  check(view.text == "", "An echo-marked reset retained an undelivered keystroke: \(view.text)")
  view.editor.insertText("n")
  check(view.text == "n", "Typing after an echo-marked reset restored the previous keystroke")
  view.setControlledDocumentJson(document("", revision: 1, resetGeneration: 1, isNativeEcho: true))
  check(view.text == "n", "An ordinary mismatched echo overwrote newer native typing")
}

// Moving the editor to another draft can lower the parent's reset generation; that payload stays ordinary.
do {
  let view = makeEditor("draft a")
  view.setControlledDocumentJson(document("", revision: 0, resetGeneration: 2))
  view.setControlledDocumentJson(document("draft b", revision: 0, resetGeneration: 1))
  check(view.text == "draft b", "A lower reset generation was rejected")
  view.editor.insertText("!")
  check(
    view.onComposerChange.payloads.last?["resetGeneration"] as? Int == 2,
    "A lower reset generation rewound the editor's"
  )
}

// Without a reset, a payload behind the native revision still loses to newer typing.
do {
  let view = makeEditor("ab")
  view.editor.selectedRange = NSRange(location: 2, length: 0)
  view.editor.insertText("c")
  view.setControlledDocumentJson(document("ab", revision: 0))
  check(view.text == "abc", "A stale controlled value overwrote newer native typing")
}

// A send clear during an IME composition must not come back when the composition commits.
do {
  let view = makeEditor("hello ")
  view.editor.selectedRange = NSRange(location: 6, length: 0)
  view.editor.setMarkedText("wor", selectedRange: NSRange(location: 3, length: 0))
  check(view.editor.markedTextRange != nil, "Harness could not start a composition")
  let revision = view.onComposerChange.payloads.last?["eventCount"] as? Int ?? 0
  view.setControlledDocumentJson(document("", revision: revision, resetGeneration: 1))
  view.editor.unmarkText()
  check(view.text == "", "Send clear lost to a committed composition: \(view.text)")
  check(
    !view.onComposerChange.payloads.contains { ($0["value"] as? String)?.contains("hello") == true && ($0["resetGeneration"] as? Int) == 1 },
    "Committed composition republished the sent draft"
  )
}

// Only the transcript based on the latest marked text can commit the composition.
do {
  let view = makeEditor("hello ")
  view.editor.selectedRange = NSRange(location: 6, length: 0)
  view.editor.setMarkedText("wor", selectedRange: NSRange(location: 3, length: 0))
  let revision = view.readState()["eventCount"] as! Int
  view.setControlledDocumentJson(document("hello spoken", revision: revision - 1, dictationId: 1))
  check(view.editor.markedTextRange != nil, "Stale dictation ended composition")
  view.setControlledDocumentJson(document("hello wor spoken", revision: revision, dictationId: 1))
  check(view.editor.markedTextRange == nil, "Dictation did not finish the composition")
  view.editor.insertText("!")
  check(view.text.contains("wor") && view.text.contains("spoken"), "Typing lost the composed text or transcript")
  check(view.onComposerChange.payloads.last?["dictationId"] as? Int == 1, "Typing did not acknowledge dictation")
}

// An echo that only shifts a chip keeps the rendered text; moving or relabeling the chip redraws it.
do {
  let draft = "hi! @README.md @README.md"
  let view = makeEditor("hi @README.md @README.md", tokensJson: mention("README.md", at: 3))
  let rendered = view.chip(at: 3)
  check(rendered != nil, "Harness could not render the chip")
  view.editor.selectedRange = NSRange(location: 2, length: 0)
  view.editor.insertText("!")
  let revision = view.onComposerChange.payloads.last?["eventCount"] as? Int ?? 0
  view.setControlledDocumentJson(document(draft, revision: revision, isNativeEcho: true, tokensJson: mention("README.md", at: 4)))
  check(view.chip(at: 4) === rendered, "An echo that only moved a chip replaced the text")
  view.setControlledDocumentJson(document(draft, revision: revision, tokensJson: mention("Readme", at: 4)))
  check((view.chip(at: 4) as? ComposerTextAttachment)?.label == "Readme", "A relabeled chip was not redrawn")
  view.setControlledDocumentJson(document(draft, revision: revision, tokensJson: mention("Readme", at: 15)))
  check(view.chip(at: 4) == nil && view.chip(at: 15) != nil, "A chip moved to another copy of its source stayed on the old one")
}

// A chip source that changes only in Unicode normalization is rebuilt from the new text.
do {
  let view = makeEditor("@\u{00E9}", tokensJson: mention("e", at: 0, source: "@\u{00E9}"))
  view.setControlledDocumentJson(document("@e\u{0301}", revision: 0, tokensJson: mention("e", at: 0, source: "@e\u{0301}")))
  check(view.text.utf16.elementsEqual("@e\u{0301}".utf16), "A renormalized chip source kept the old text")
}

// The placeholder label is hidden from VoiceOver, so the text view must carry it.
do {
  let view = makeEditor("")
  view.setPlaceholder("Ask anything")
  check(view.editor.accessibilityLabel == "Ask anything", "VoiceOver label: \(String(describing: view.editor.accessibilityLabel))")
}

// Cutting a chip is undoable: Undo restores the chip and tells the parent, Redo removes it again.
// The parent echoes each edit with its re-derived chips; those echoes must not rebuild the text.
do {
  let view = makeEditor("hi @README.md ok", tokensJson: mention("README.md", at: 3))
  func echo() {
    let revision = view.onComposerChange.payloads.last?["eventCount"] as? Int ?? 0
    let chips = view.text.contains("@README.md") ? mention("README.md", at: 3) : "[]"
    view.setControlledDocumentJson(document(view.text, revision: revision, isNativeEcho: true, tokensJson: chips))
  }
  view.editor.selectedRange = NSRange(location: 3, length: 2)
  view.editor.cut(nil)
  check(view.text == "hi ok", "Cut left the selection behind: \(view.text)")
  check(view.onComposerChange.payloads.last?["value"] as? String == "hi ok", "Cut did not emit the new value")
  echo()
  view.editor.undoManager?.undo()
  check(view.text == "hi @README.md ok", "Undo did not restore the cut text: \(view.text)")
  let restored = view.chip(at: 3)
  check(restored is ComposerTextAttachment, "Undo did not restore the cut chip")
  check(view.onComposerChange.payloads.last?["value"] as? String == "hi @README.md ok", "Undo did not emit the restored value")
  echo()
  check(view.chip(at: 3) === restored, "The parent's echo of the restored chip rebuilt the text and dropped Redo")
  view.editor.undoManager?.redo()
  check(view.text == "hi ok", "Redo did not cut again: \(view.text)")
}

print("composer editor tests passed")

private let dropEditor = ComposerTextView()
private let image = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).image { context in
  UIColor.red.setFill()
  context.fill(CGRect(x: 0, y: 0, width: 8, height: 8))
}
private let imageProvider = NSItemProvider(object: image)
private let pngProvider = NSItemProvider(item: image.pngData()! as NSData, typeIdentifier: UTType.png.identifier)
private let textProvider = NSItemProvider(object: "plain text" as NSString)
private let fileProvider = NSItemProvider(item: Data("file".utf8) as NSData, typeIdentifier: UTType.data.identifier)

check(dropEditor.canPaste([imageProvider]), "An image drag must reach the composer's UITextDropDelegate")
check(dropEditor.canPaste([pngProvider]), "A PNG representation must reach the image drop handler")
check(dropEditor.canPaste([imageProvider, pngProvider]), "A multi-image drag must be accepted")

private let defaultEditor = UITextView()
for providers in [[textProvider], [], [fileProvider], [imageProvider, textProvider], [imageProvider, fileProvider]] {
  check(dropEditor.canPaste(providers) == defaultEditor.canPaste(providers), "Non-image-only sessions must retain UIKit behavior")
}

dropEditor.isReadOnly = true
check(!dropEditor.canPaste([imageProvider]), "A read-only composer must reject image drops")
dropEditor.isReadOnly = false
dropEditor.isEditable = false
check(!dropEditor.canPaste([imageProvider]), "A noneditable composer must reject image drops")
dropEditor.isEditable = true
check(dropEditor.canPaste([imageProvider]), "An unlocked composer must accept image drops again")
print("Composer image-drop eligibility checks passed")

private final class ImmediateImageProvider: NSItemProvider {
  let image: UIImage
  private(set) var loadCount = 0

  init(image: UIImage) {
    self.image = image
    super.init()
    registerObject(image, visibility: .all)
  }

  override func loadObject(
    ofClass aClass: NSItemProviderReading.Type,
    completionHandler: @escaping @Sendable (NSItemProviderReading?, Error?) -> Void
  ) -> Progress {
    loadCount += 1
    completionHandler(image, nil)
    return Progress(totalUnitCount: 1)
  }
}

private let pasteEditor = ComposerTextView()
private let pasteProvider = ImmediateImageProvider(image: image)
private var pastedImages: [[String]] = []
pasteEditor.text = "Keep this draft"
pasteEditor.onPasteImages = { pastedImages.append($0) }
pasteEditor.paste(itemProviders: [pasteProvider])

for readOnly in [true, false] {
  let lockedEditor = ComposerTextView()
  let provider = ImmediateImageProvider(image: image)
  lockedEditor.isReadOnly = readOnly
  lockedEditor.isEditable = readOnly
  lockedEditor.paste(itemProviders: [provider])
  check(provider.loadCount == 0, "Locked inputs must not load pasted image providers")
}

func interceptedPaste(_ items: [String]) -> String? {
  let savedItems = UIPasteboard.general.items
  defer { UIPasteboard.general.items = savedItems }
  let editor = ComposerTextView()
  editor.textPasteThresholdBytes = 32 * 1024
  var intercepted: String?
  editor.onPasteText = { text, _ in intercepted = text }
  UIPasteboard.general.items = items.map { [UTType.utf8PlainText.identifier: $0] }
  editor.paste(nil)
  return intercepted
}
let halfA = String(repeating: "A", count: 20_000)
let halfB = String(repeating: "B", count: 20_000)
check(interceptedPaste([halfA, halfB]) == halfA + halfB, "Text items that together reach the threshold must fold")

// Two-frame animated GIF: a mixed paste keeps the GIF's original bytes and the still image's PNG, in order.
private let gifBytes = Data(base64Encoded: "R0lGODlhAQABAIEAAP8AAAAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAQABAAAIBAABBAQAIfkEAAoAAAAsAAAAAAEAAQCBAP8AAAAAAAAAAAAACAQAAQQEADs=")!
private let gifProvider = NSItemProvider()
gifProvider.registerDataRepresentation(forTypeIdentifier: UTType.gif.identifier, visibility: .all) { completion in
  completion(gifBytes, nil)
  return nil
}
private let gifEditor = ComposerTextView()
gifEditor.onPasteImages = { urls in
  let files = urls.compactMap(URL.init(string:))
  let contents = files.compactMap { try? Data(contentsOf: $0) }
  files.forEach { try? FileManager.default.removeItem(at: $0) }
  check(files.map(\.pathExtension) == ["gif", "png"], "A mixed paste must keep each image's format, in order: \(urls)")
  check(contents.first == gifBytes, "A pasted animated GIF must keep its original bytes")
  check(contents.count == 2 && contents[1] == image.pngData(), "The still image beside a GIF must still attach as PNG")
  print("Composer GIF-paste checks passed")
  stalledEditor.paste(itemProviders: [stalledProvider])
  check(stalledProvider.finish != nil, "The stalled provider must have been asked for its image")
  guard let pasteDeadline else { return check(false, "A paste waiting for an image must schedule its deadline") }
  pasteDeadline.perform()
}

// A provider whose bytes never arrive, like a photo its cloud provider has not downloaded.
private final class StalledImageProvider: NSItemProvider {
  var finish: ((Data?, Error?) -> Void)?

  override init() {
    super.init()
    registerDataRepresentation(forTypeIdentifier: UTType.png.identifier, visibility: .all) { _ in nil }
  }

  override func loadDataRepresentation(
    forTypeIdentifier typeIdentifier: String,
    completionHandler: @escaping @Sendable (Data?, Error?) -> Void
  ) -> Progress {
    finish = completionHandler
    return Progress(totalUnitCount: 1)
  }
}
private let stalledProvider = StalledImageProvider()
private var pasteDeadline: DispatchWorkItem?
private var stalledEvents: [String] = []
private let stalledEditor = ComposerTextView()
stalledEditor.schedulePasteDeadline = { pasteDeadline = $0 }
stalledEditor.onPasteImages = { urls in stalledEvents.append("images \(urls.count)") }
stalledEditor.onPasteImagesPending = { delta, unreadable in
  stalledEvents.append("\(delta) \(unreadable)")
  guard delta < 0 else { return }
  let settled = ["1 false", "-1 true"]
  check(stalledEvents == settled, "A stalled image must be reported and stop holding the paste: \(stalledEvents)")
  // The handler runs inline, so a late load has been turned away by the time it returns.
  stalledProvider.finish?(image.pngData(), nil)
  DispatchQueue.main.async {
    check(stalledEvents == settled, "A load that finishes after the deadline must be ignored: \(stalledEvents)")
    print("Composer stalled-paste checks passed")
    exit(0)
  }
}

// A provider that finishes on a later main-queue turn, like a full-size photo still loading.
private let deferredPNG = image.pngData()!
private let deferredProvider = NSItemProvider()
deferredProvider.registerDataRepresentation(forTypeIdentifier: UTType.png.identifier, visibility: .all) { completion in
  DispatchQueue.main.async { completion(deferredPNG, nil) }
  return nil
}
private var pendingDeltas: [Int] = []
private let deferredEditor = ComposerTextView()
deferredEditor.onPasteImagesPending = { delta, _ in pendingDeltas.append(delta) }

// Inline provider completion places the attachment callback before this main-queue check.
DispatchQueue.main.async {
  check(pastedImages.count == 1, "An accepted provider-based paste must emit exactly one attachment batch")
  check(pastedImages[0].count == 1, "One pasted image must produce one attachment")
  guard let url = URL(string: pastedImages[0][0]),
        let data = try? Data(contentsOf: url),
        let decoded = UIImage(data: data) else {
    check(false, "Provider-based paste must create a readable image file")
    return
  }
  try? FileManager.default.removeItem(at: url)
  check(decoded.cgImage?.width == image.cgImage?.width &&
        decoded.cgImage?.height == image.cgImage?.height && data == image.pngData(),
        "The attachment must contain the pasted image's pixels")
  check(pasteEditor.text == "Keep this draft", "Image paste must preserve the draft text")
  print("Composer provider-paste checks passed")
  deferredEditor.onPasteImages = { urls in
    urls.compactMap(URL.init(string:)).forEach { try? FileManager.default.removeItem(at: $0) }
    DispatchQueue.main.async {
      check(pendingDeltas == [1, -1], "A finished paste must settle its preparation: \(pendingDeltas)")
      print("Composer paste-preparation checks passed")
      check(gifProvider.canLoadObject(ofClass: UIImage.self), "A GIF provider must take the image paste path")
      gifEditor.paste(itemProviders: [gifProvider, ImmediateImageProvider(image: image)])
    }
  }
  deferredEditor.paste(itemProviders: [deferredProvider])
  check(pendingDeltas == [1], "Preparation must be reported before the provider finishes: \(pendingDeltas)")
}
dispatchMain()
