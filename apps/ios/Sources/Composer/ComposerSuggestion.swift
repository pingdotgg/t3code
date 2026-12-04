import Foundation

struct ComposerTrigger: Equatable {
    let marker: Character
    let query: String
    let range: NSRange

    init?(text: String, selection: NSRange) {
        guard selection.length == 0, let caret = Range(selection, in: text)?.lowerBound else { return nil }
        let prefix = text[..<caret]
        let token = prefix.suffix(257).reversed().prefix { !$0.isWhitespace }.reversed()
        guard let marker = token.first, marker == "@" || marker == "/" || marker == "$" else { return nil }
        let word = String(token)
        let tail = text[caret...].prefix(257).prefix { !$0.isWhitespace }
        if marker == "/", (word.dropFirst() + tail).contains(where: { $0 == "/" || $0 == "\\" }) { return nil }
        if marker == "$", word.dropFirst().wholeMatch(of: #/\.?[0-9][0-9,._]*(?:[kKmMbBtT]|[eE][0-9]+)?[.,;:!?)]*/#) != nil { return nil }
        if Self.inCode(prefix) { return nil }
        self.marker = marker
        query = String(word.dropFirst())
        let length = word.utf16.count
        range = NSRange(location: selection.location - length, length: length + tail.utf16.count)
    }

    private static func inCode(_ prefix: Substring) -> Bool {
        guard prefix.contains("`") || prefix.contains("~~~") else { return false }
        var fence: Substring?
        for line in prefix.split(separator: "\n", omittingEmptySubsequences: false) {
            let content = line.drop(while: { $0 == " " })
            if let opening = fence {
                if content.hasPrefix(opening), content.dropFirst(opening.count).allSatisfy({ $0 == opening.first || $0.isWhitespace }) {
                    fence = nil
                }
            } else if content.hasPrefix("```") || content.hasPrefix("~~~") {
                fence = content.prefix(while: { $0 == content.first })
            }
        }
        guard fence == nil else { return true }
        let line = prefix[(prefix.lastIndex(of: "\n") ?? prefix.startIndex)...]
        return line.filter { $0 == "`" }.count % 2 != 0
    }

    func replacement(in text: String, with token: String) -> (range: NSRange, text: String)? {
        guard let span = Range(range, in: text) else { return nil }
        let following = text[span.upperBound...].first
        if token.isEmpty, following == " " {
            return (NSRange(location: range.location, length: range.length + 1), "")
        }
        let value = following?.isWhitespace == true && token.hasSuffix(" ") ? String(token.dropLast()) : token
        return (range, value)
    }

    static func link(_ path: String) -> String {
        let name = (path as NSString).lastPathComponent.reduce(into: "") { result, character in
            switch character {
            case "[": result += "&#91;"
            case "]": result += "&#93;"
            case "\\", "*", "_", "~", "&", "`", "<": result += "\\\(character)"
            default: result.append(character)
            }
        }
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "/-._~"))
        let rooted = !path.contains("/") && !path.contains(".") ? "./" + path : path
        let destination = rooted.addingPercentEncoding(withAllowedCharacters: allowed) ?? rooted
        return "[\(name)](\(destination)) "
    }
}
