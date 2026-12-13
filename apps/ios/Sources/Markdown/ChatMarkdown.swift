import UIKit

extension NSAttributedString {
    // attributedSubstring rebuilds every retained syntax run. Copying the run
    // storage and trimming the short, changing tail is much cheaper for streams.
    func keepingPrefix(_ length: Int) -> NSAttributedString {
        if length == self.length { return NSAttributedString(attributedString: self) }
        let copy = NSMutableAttributedString(attributedString: self)
        copy.deleteCharacters(in: NSRange(location: length, length: self.length - length))
        return NSAttributedString(attributedString: copy)
    }
}

enum ChatMarkdown {
    private final class Prefix {
        let source: String
        let rendered: NSAttributedString

        init(source: String, rendered: NSAttributedString) {
            self.source = source
            self.rendered = rendered
        }
    }

    private static let messages: NSCache<NSString, NSAttributedString> = {
        let cache = NSCache<NSString, NSAttributedString>()
        cache.totalCostLimit = 12 * 1024 * 1024
        cache.countLimit = 512
        return cache
    }()

    private static let prefixes: NSCache<NSString, Prefix> = {
        let cache = NSCache<NSString, Prefix>()
        cache.countLimit = 8
        cache.totalCostLimit = 4 * 1024 * 1024
        return cache
    }()

    static func render(
        _ text: String, category: UIContentSizeCategory = .large, width: CGFloat = 340,
        streamingID: String? = nil, interactive: Bool = false, previews: Bool = false,
        sizes: ReadingSizes = .current
    ) -> NSAttributedString {
        let width = max(1, width.rounded(.down))
        func key(_ width: CGFloat) -> NSString {
            "\(category.rawValue):\(sizes.text):\(sizes.code ?? 0):\(sizes.assistiveReading):\(width):\(interactive):\(previews):\(streamingID ?? text)" as NSString
        }
        // TextKit wraps most messages without changing their attributes. Width
        // zero is reserved for those finished messages. Streaming prefixes can
        // include width-dependent blocks, so always keep their exact width.
        let sharedKey = streamingID == nil ? key(0) : nil
        if let sharedKey, let cached = messages.object(forKey: sharedKey) { return cached }
        let widthKey = key(width)
        if streamingID == nil, let cached = messages.object(forKey: widthKey) { return cached }

        // A later reference definition can change links anywhere in a document.
        let incremental = streamingID != nil && !text.utf8.contains(13) && text.range(of: "]:", options: .literal) == nil
        let previous = incremental ? prefixes.object(forKey: widthKey) : nil
        let prefix = previous.flatMap { text.utf8.starts(with: $0.source.utf8) ? $0 : nil }
        let offset = text.utf8.index(text.startIndex, offsetBy: prefix?.source.utf8.count ?? 0)
        let source = String(text[offset...])
        let renderer = MarkdownRenderer(
            category: category, sizes: sizes, width: width, prefix: prefix?.rendered, streamingID: streamingID,
            interactive: interactive, previews: previews
        )
        if streamingID != nil, renderer.appendOpenFence(source) { return renderer.finish() }
        let options = AttributedString.MarkdownParsingOptions(appliesSourcePositionAttributes: incremental)
        guard let parsed = try? AttributedString(markdown: source, options: options) else {
            return renderer.plainText(source)
        }
        if parsed.characters.isEmpty { return prefix?.rendered ?? renderer.plainText(source) }

        for (intent, range) in parsed.runs[\.presentationIntent] {
            renderer.append(parsed[range], intent: intent)
        }
        let rendered = renderer.finish()
        if let sharedKey {
            messages.setObject(rendered, forKey: renderer.dependsOnWidth ? widthKey : sharedKey,
                               cost: text.utf8.count + rendered.length * 16)
        } else if incremental, let boundary = renderer.boundary,
                  let split = source.lineStart(boundary.line),
                  source[..<split].hasSuffix("\n\n") || boundary.fence {
            // Only reuse a prefix that ends before the last top-level block. Its tail may
            // still change shape as more tokens complete a list, table, or code fence.
            let stable = Prefix(
                source: (prefix?.source ?? "") + source[..<split],
                rendered: rendered.keepingPrefix(boundary.length)
            )
            prefixes.setObject(stable, forKey: widthKey, cost: stable.source.utf8.count + stable.rendered.length * 16)
        }
        return rendered
    }
}

private extension String {
    func lineStart(_ line: Int) -> Index? {
        var start = startIndex
        for _ in 1..<max(1, line) {
            guard let end = utf8[start...].firstIndex(of: 10) else { return nil }
            start = utf8.index(after: end)
        }
        return start
    }
}

private final class MarkdownRenderer {
    private let output: NSMutableAttributedString
    private let body: UIFont
    private let mono: UIFont
    private let codeLineHeight: CGFloat
    private let width: CGFloat
    private let streamingID: String?
    private let interactive: Bool
    private let previews: Bool
    private var seenItems = Set<Int>()
    private var table: MarkdownTable?
    private var followsList = false
    private(set) var dependsOnWidth = false
    private(set) var boundary: (line: Int, length: Int, fence: Bool)?

    init(
        category: UIContentSizeCategory, sizes: ReadingSizes, width: CGFloat, prefix: NSAttributedString?, streamingID: String?,
        interactive: Bool, previews: Bool
    ) {
        output = NSMutableAttributedString(attributedString: prefix ?? NSAttributedString())
        body = sizes.bodyFont(for: category)
        mono = sizes.markdownCodeFont(for: category, body: body)
        codeLineHeight = interactive ? sizes.minimumCodeLineHeight(for: category) : 0
        self.width = width
        self.streamingID = streamingID
        self.interactive = interactive
        self.previews = previews
    }

    func plainText(_ source: String) -> NSAttributedString {
        appendParagraph(NSAttributedString(string: source, attributes: [.font: body, .foregroundColor: UIColor.label]))
        return finish()
    }

    func finish() -> NSAttributedString {
        flushTable()
        return NSAttributedString(attributedString: output)
    }

    func append(_ text: AttributedSubstring, intent: PresentationIntent?) {
        let components = intent?.components ?? []
        let kind = components.first?.kind
        let items = components.filter { if case .listItem = $0.kind { return true }; return false }
        defer { followsList = !items.isEmpty }
        if case .tableCell(let column) = kind, components.count >= 3,
           case .table(let columns) = components[2].kind {
            let id = components[2].identity
            if table?.id != id {
                flushTable()
                table = MarkdownTable(id: id, columns: columns)
            }
            let row = components[1]
            let font = UIFont.systemFont(ofSize: body.pointSize * 0.92, weight: row.kind == .tableHeaderRow ? .semibold : .regular)
            table?.add(inline(text, font: font, color: .label), row: row, column: column)
            return
        }

        flushTable()
        // A new "1" after a blank line can still turn into another item of the previous list.
        if !followsList, components.count == 1, output.length > 0,
           let line = text.runs.first?.markdownSourcePosition?.startLine, line > 1 {
            if case .codeBlock = kind {
                boundary = (line, output.length, true)
            } else {
                boundary = (line, output.length, false)
            }
        }

        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = 3
        paragraph.paragraphSpacing = 10
        let quoted = components.contains { $0.kind == .blockQuote }
        var color: UIColor = quoted ? .secondaryLabel : .label
        var font = body
        switch kind {
        case .header(let level):
            let scale: CGFloat = level == 1 ? 1.35 : level == 2 ? 1.2 : 1.05
            font = .systemFont(ofSize: body.pointSize * scale, weight: .semibold)
            paragraph.paragraphSpacingBefore = 8
        case .thematicBreak:
            color = .separator
        default: break
        }

        let list = items.first
        var marker = quoted ? "│  " : ""
        if let item = list, case .listItem(let ordinal) = item.kind {
            let indent = body.pointSize * 1.25
            if items.count > 1 { dependsOnWidth = true }
            paragraph.firstLineHeadIndent += min(width / 3, CGFloat(items.count - 1) * indent)
            paragraph.paragraphSpacing = 4
            if seenItems.insert(item.identity).inserted {
                let ordered = components.first { $0.kind == .orderedList || $0.kind == .unorderedList }?.kind == .orderedList
                marker += ordered ? "\(ordinal).  " : "•  "
            } else {
                paragraph.firstLineHeadIndent += indent
            }
        }
        if case .codeBlock(let hint) = kind {
            var code = String(text.characters)
            if code.last == "\n" { code.removeLast() }
            let language = hint?.split(whereSeparator: \.isWhitespace).first.map(String.init)
            appendCode(code, language: language, indent: paragraph.firstLineHeadIndent, marker: marker)
            return
        }

        let content = inline(text, font: font, color: color)
        if case .header(let level) = kind {
            content.addAttribute(.accessibilityTextHeadingLevel, value: level, range: NSRange(location: 0, length: content.length))
        }
        if list != nil, ["[ ] ", "[x] ", "[X] "].contains(where: content.string.hasPrefix) {
            marker = (quoted ? "│  " : "") + (content.string.hasPrefix("[ ] ") ? "☐  " : "☑  ")
            content.deleteCharacters(in: NSRange(location: 0, length: 4))
        }
        paragraph.headIndent = paragraph.firstLineHeadIndent
        if !marker.isEmpty {
            let prefix = NSAttributedString(string: marker, attributes: [.font: body, .foregroundColor: UIColor.secondaryLabel])
            paragraph.headIndent += ceil(prefix.size().width)
            content.insert(prefix, at: 0)
        }
        content.addAttribute(.paragraphStyle, value: paragraph, range: NSRange(location: 0, length: content.length))
        if previews, text.runs.count == 1, let image = text.runs.first?.imageURL.flatMap(Self.destination),
           image.scheme == "t3-file", AttachmentPreview.isMovie(image.pathExtension)
            || ["png", "jpg", "jpeg", "gif", "webp", "heic", "avif"].contains(image.pathExtension.lowercased()) {
            dependsOnWidth = true
            let space = NSMutableParagraphStyle()
            space.minimumLineHeight = min(224, width * 0.62)
            space.maximumLineHeight = space.minimumLineHeight
            content.insert(NSAttributedString(string: "\n", attributes: [
                .font: body, .paragraphStyle: space, .chatAccessory: image,
            ]), at: 0)
        }
        appendParagraph(content)
    }

    // A flush-left open fence has a literal body. A possible closing delimiter,
    // indentation, or nonstandard info string goes back through Foundation.
    func appendOpenFence(_ source: String) -> Bool {
        guard source.hasPrefix("~~~") || source.hasPrefix("```"),
              let newline = source.firstIndex(of: "\n") else { return false }
        let opening = source[..<newline]
        let marker = opening.prefix { $0 == opening.first }
        let language = opening.dropFirst(marker.count).trimmingCharacters(in: .whitespaces)
        guard language.utf8.count < 64,
              language.allSatisfy({ $0.isLetter || $0.isNumber || "+#-._".contains($0) }) else { return false }
        let start = source.index(after: newline)
        guard start < source.endIndex, !source.utf8.contains(0), !source.utf8.contains(13),
              source.range(of: marker, options: .literal, range: start..<source.endIndex) == nil else { return false }
        var code = source[start...]
        if code.last == "\n" { code.removeLast() }
        appendCode(String(code), language: language)
        return true
    }

    private func appendCode(_ code: String, language: String?, indent: CGFloat = 0, marker: String = "") {
        guard !code.isEmpty else { return }
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = 2
        paragraph.paragraphSpacing = 2
        paragraph.minimumLineHeight = codeLineHeight
        paragraph.defaultTabInterval = mono.pointSize * 2.4
        paragraph.tabStops = []
        paragraph.firstLineHeadIndent = indent + 12
        paragraph.headIndent = indent + 12 + mono.pointSize
        paragraph.tailIndent = -12
        let content = ChatCode.highlight(
            code, language: language, font: mono,
            streamingID: indent == 0 && marker.isEmpty ? streamingID : nil, paragraph: paragraph
        )
        let lastLine = (code as NSString).paragraphRange(for: NSRange(location: content.length - 1, length: 1))
        let lastStyle = content.attribute(.paragraphStyle, at: lastLine.location, effectiveRange: nil) as? NSParagraphStyle
        let end = NSMutableParagraphStyle()
        end.setParagraphStyle(lastStyle ?? paragraph)
        end.paragraphSpacing = 12
        content.addAttribute(.paragraphStyle, value: end, range: lastLine)
        if interactive {
            let header = NSMutableParagraphStyle()
            let font = UIFont.monospacedSystemFont(ofSize: body.pointSize * 0.78, weight: .medium)
            header.firstLineHeadIndent = indent + 12
            header.tailIndent = -52 - MarkdownAccessory.insertWidth
            header.lineBreakMode = .byTruncatingTail
            header.minimumLineHeight = max(44, font.lineHeight + 12)
            let name = String((language ?? "").prefix(32))
            let label = marker + (name.isEmpty ? String(localized: "Code") : name)
            let shell = ["sh", "shell", "bash", "zsh", "fish"].contains(name.lowercased())
            let command = shell ? TerminalInput.canInsert(code) : name.isEmpty && TerminalInput.isInlineCommand(code)
            content.insert(NSAttributedString(string: label + "\n", attributes: [
                .font: font, .foregroundColor: UIColor.secondaryLabel, .paragraphStyle: header,
                .baselineOffset: (header.minimumLineHeight - font.lineHeight) / 2,
                .chatAccessory: true, .chatCodeSurface: true, .chatTerminalCommand: command,
            ]), at: 0)
        } else if !marker.isEmpty {
            content.insert(NSAttributedString(string: marker, attributes: [.font: body, .foregroundColor: UIColor.secondaryLabel]), at: 0)
        }
        appendParagraph(content)
    }

    private func inline(_ text: AttributedSubstring, font: UIFont, color: UIColor) -> NSMutableAttributedString {
        let result = NSMutableAttributedString()
        for run in text.runs {
            let traits = run.inlinePresentationIntent ?? []
            var value = String(text[run.range].characters)
            if traits.contains(.softBreak) || traits.contains(.lineBreak) { value = "\u{2028}" }
            if traits.contains(.inlineHTML), ["<br>", "<br/>", "<br />"].contains(value.lowercased()) {
                value = "\u{2028}"
            }
            var attributes: [NSAttributedString.Key: Any] = [.foregroundColor: color]
            var face = traits.contains(.code) ? mono : font
            var symbols = face.fontDescriptor.symbolicTraits
            if traits.contains(.stronglyEmphasized) { symbols.insert(.traitBold) }
            if traits.contains(.emphasized) { symbols.insert(.traitItalic) }
            if symbols != face.fontDescriptor.symbolicTraits, let descriptor = face.fontDescriptor.withSymbolicTraits(symbols) {
                face = UIFont(descriptor: descriptor, size: face.pointSize)
            }
            attributes[.font] = face
            if traits.contains(.code) {
                attributes[.chatInlineCode] = true
                attributes[.foregroundColor] = ChatCode.inline
            }
            if traits.contains(.strikethrough) { attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
            if let image = run.imageURL, value == "\u{fffc}" {
                value = image.lastPathComponent.isEmpty ? image.absoluteString : image.lastPathComponent
            }
            let link = (run.link ?? run.imageURL).flatMap(Self.destination)
                ?? (traits.contains(.code) ? Self.inlineFile(value) : nil)
            if let url = link {
                attributes[.link] = url
                attributes[.foregroundColor] = UIColor.appAccent
            } else if interactive, traits.contains(.code), !traits.contains(.strikethrough),
                      run.link == nil, run.imageURL == nil, TerminalInput.isInlineCommand(value) {
                attributes[.textItemTag] = value
                attributes[.foregroundColor] = UIColor.appAccent
                attributes[.underlineStyle] = NSUnderlineStyle.single.rawValue
            }
            result.append(NSAttributedString(string: value, attributes: attributes))
        }
        return result
    }

    private static func inlineFile(_ value: String) -> URL? {
        guard !value.contains("//"),
              value.range(of: #"^(?:[\w.@+~-]*/)*[\w@+~-][\w.@+~-]*\.\w+(?:(?::\d+){1,2}|#L\d+(?:-L?\d+)?)?$"#,
                          options: .regularExpression) != nil,
              value.contains("/") || value.contains(":") || value.contains("#L") else { return nil }
        return URL(string: "t3-file:" + value)
    }

    private static func destination(_ url: URL) -> URL? {
        switch url.scheme?.lowercased() {
        case "http", "https", "mailto", "tel", "t3-thread", "t3-file": return url
        case "t3code-native", "t3code", "t3code-dev", "t3code-preview":
            return url.host == "threads" || url.host == "new" ? url : nil
        case nil, "file", "sandbox":
            guard url.host?.isEmpty != false, !url.path.isEmpty else { return nil }
            if url.scheme == nil { return URL(string: "t3-file:" + url.relativeString) }
            guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return nil }
            parts.scheme = "t3-file"
            return parts.url
        default:
            // Foundation treats the filename in File.swift:42 as a URL scheme.
            return inlineFile(url.absoluteString)
        }
    }

    private func flushTable() {
        guard let table else { return }
        dependsOnWidth = true
        appendParagraph(table.render(width: width, font: body))
        self.table = nil
    }

    private func appendParagraph(_ content: NSAttributedString) {
        guard content.length > 0 else { return }
        if output.length > 0 {
            var separator: [NSAttributedString.Key: Any] = [.font: body]
            separator[.paragraphStyle] = output.attribute(.paragraphStyle, at: output.length - 1, effectiveRange: nil)
            output.append(NSAttributedString(string: "\n", attributes: separator))
        }
        output.append(content)
    }
}
