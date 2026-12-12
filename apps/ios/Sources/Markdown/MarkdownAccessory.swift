import UIKit

struct MarkdownAccessory: Hashable {
    static let insertWidth: CGFloat = 76

    let index: Int
    let image: URL?
    let isCommand: Bool
    let codeNumber: Int

    static func collect(in text: NSAttributedString) -> [Self] {
        var result: [Self] = []
        var codeNumber = 0
        text.enumerateAttribute(.chatAccessory, in: NSRange(location: 0, length: text.length)) { value, range, _ in
            guard let value else { return }
            if value is Bool { codeNumber += 1 }
            let command = text.attribute(.chatTerminalCommand, at: range.location, effectiveRange: nil) as? Bool
            result.append(Self(index: range.location, image: value as? URL, isCommand: command == true, codeNumber: codeNumber))
        }
        return result
    }
}

struct MarkdownCodeBlock {
    let source: String
    let language: String

    init?(_ text: NSAttributedString, at index: Int) {
        guard index >= 0, index < text.length else { return nil }
        let all = NSRange(location: 0, length: text.length)
        var range = NSRange()
        let header = text.attribute(.chatAccessory, at: index, longestEffectiveRange: &range, in: all) as? Bool
        let start = header == true ? NSMaxRange(range) : index
        guard start < text.length,
              let hint = text.attribute(.chatCodeBlock, at: start, longestEffectiveRange: &range, in: all) as? String
        else { return nil }
        source = (text.string as NSString).substring(with: range)
        language = hint
    }

    var markdown: String {
        var length = 3
        var run = 0
        for byte in source.utf8 {
            run = byte == 96 ? run + 1 : 0
            length = max(length, run + 1)
        }
        let fence = String(repeating: "`", count: length)
        return "\(fence)\(language)\n\(source)\n\(fence)"
    }
}
