import AppKit

// Pasting goes through the clipboard the user shares with every app, so what was there is put
// back once the target app has had time to read it.
enum Paste {
  private static let readDelayNanoseconds: UInt64 = 400_000_000
  // What a paste in flight must put back if the helper is told to stop before it can.
  @MainActor private static var pendingRestore: [[(NSPasteboard.PasteboardType, Data)]]?

  /// Puts back the user's clipboard when the helper stops mid-paste.
  @MainActor
  static func restorePending() {
    guard let saved = pendingRestore else { return }
    pendingRestore = nil
    restore(saved)
  }

  @MainActor
  static func paste(_ text: String, format: String, pid: pid_t) async throws {
    guard ["text", "markdown", "html"].contains(format) else {
      throw Failure(.invalidRequest, "format must be text, markdown or html.")
    }
    let rich = format == "markdown" ? try markdown(text) : nil
    let board = NSPasteboard.general
    let saved = (board.pasteboardItems ?? []).map { item in
      item.types.compactMap { type in item.data(forType: type).map { (type, $0) } }
    }
    pendingRestore = saved
    board.clearContents()
    switch format {
    case "markdown":
      if let rich, let rtf = rich.rtf(from: NSRange(location: 0, length: rich.length)) {
        board.setData(rtf, forType: .rtf)
      }
      board.setString(text, forType: .string)
    case "html":
      board.setString(text, forType: .html)
      board.setString(plain(html: text), forType: .string)
    default:
      board.setString(text, forType: .string)
    }
    do {
      try Input.press(pid: pid, code: 9, flags: .maskCommand)
    } catch {
      restorePending()
      throw error
    }
    try? await Task.sleep(nanoseconds: readDelayNanoseconds)
    restorePending()
  }

  private static func restore(_ saved: [[(NSPasteboard.PasteboardType, Data)]]) {
    let board = NSPasteboard.general
    board.clearContents()
    let items = saved.map { pairs in
      let item = NSPasteboardItem()
      for (type, data) in pairs { item.setData(data, forType: type) }
      return item
    }
    if !items.isEmpty { board.writeObjects(items) }
  }

  // Foundation parses Markdown into presentation intents, which RTF ignores, so they become fonts.
  private static func markdown(_ text: String) throws -> NSAttributedString {
    let parsed: AttributedString
    do {
      parsed = try AttributedString(
        markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace))
    } catch {
      throw Failure(.invalidRequest, "The Markdown could not be read: \(error.localizedDescription)")
    }
    let base = NSFont.systemFont(ofSize: NSFont.systemFontSize)
    let out = NSMutableAttributedString()
    for run in parsed.runs {
      var font = base
      var attributes: [NSAttributedString.Key: Any] = [:]
      if let intent = run.inlinePresentationIntent {
        if intent.contains(.code) { font = .monospacedSystemFont(ofSize: base.pointSize, weight: .regular) }
        var traits: NSFontDescriptor.SymbolicTraits = []
        if intent.contains(.stronglyEmphasized) { traits.insert(.bold) }
        if intent.contains(.emphasized) { traits.insert(.italic) }
        if !traits.isEmpty {
          font = NSFont(descriptor: font.fontDescriptor.withSymbolicTraits(traits), size: font.pointSize) ?? font
        }
        if intent.contains(.strikethrough) { attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
      }
      if let link = run.link { attributes[.link] = link }
      attributes[.font] = font
      out.append(NSAttributedString(string: String(parsed[run.range].characters), attributes: attributes))
    }
    return out
  }

  private static func plain(html: String) -> String {
    guard
      let attributed = try? NSAttributedString(
        data: Data(html.utf8),
        options: [
          .documentType: NSAttributedString.DocumentType.html,
          .characterEncoding: String.Encoding.utf8.rawValue,
        ],
        documentAttributes: nil)
    else { return html }
    return attributed.string
  }
}
