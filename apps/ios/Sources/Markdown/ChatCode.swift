import UIKit

extension NSAttributedString.Key {
    static let chatCodeBlock = Self("t3.codeBlock")
    static let chatCodeSurface = Self("t3.codeSurface")
    static let chatAccessory = Self("t3.markdownAccessory")
}

enum ChatCode {
    private static let prefixes: NSCache<NSString, NSAttributedString> = {
        let cache = NSCache<NSString, NSAttributedString>()
        cache.countLimit = 8
        cache.totalCostLimit = 4 * 1024 * 1024
        return cache
    }()

    private static let keyword = UIColor(red: 1, green: 0.52, blue: 0.55, alpha: 1)
    private static let literal = UIColor(red: 0.65, green: 0.84, blue: 1, alpha: 1)
    private static let number = UIColor(red: 0.47, green: 0.75, blue: 1, alpha: 1)
    private static let function = UIColor(red: 0.82, green: 0.66, blue: 1, alpha: 1)
    private static let type = UIColor(red: 1, green: 0.72, blue: 0.44, alpha: 1)
    private static let tag = UIColor(red: 0.49, green: 0.91, blue: 0.53, alpha: 1)
    private static let comment = UIColor(red: 0.58, green: 0.63, blue: 0.68, alpha: 1)

    private static let hashComments: Set<String> = [
        "bash", "sh", "zsh", "shell", "python", "py", "ruby", "rb", "yaml", "yml", "toml", "r", "perl",
    ]

    private static let slashTokens = tokens(comment: #"//[^\n]*|/\*(?:[^*]++|\*(?!/))*+(?:\*/|\z)"#)
    private static let hashTokens = tokens(comment: "#[^\\n]*")
    private static let sqlTokens = tokens(comment: "--[^\\n]*")
    private static let markupTokens = tokens(comment: #"<!--(?:[^-]++|-(?!->))*+(?:-->|\z)"#)
    private static let diffLines = try! NSRegularExpression(pattern: #"(?m)^(?:[+-]|@@).*"#)

    private static func tokens(comment pattern: String) -> (regex: NSRegularExpression, colors: [UIColor]) {
        let keywords = """
        actor|as|async|await|break|case|catch|class|const|continue|def|default|defer|do|else|enum|export|\
        extends|extension|fallthrough|final|finally|fn|for|from|func|function|go|guard|if|implements|\
        import|in|init|interface|internal|is|let|match|mut|new|of|override|package|private|protocol|pub|\
        public|raise|repeat|return|self|some|static|struct|super|switch|this|throw|throws|try|type|typeof|\
        var|void|while|with|yield|select|where|join|order|by|group|insert|into|update|delete|values|and|or
        """
        let patterns: [(String, UIColor)] = [
            (pattern, comment),
            (#"(?:"(?:[^"\\\n]++|\\.)*+"|\b[A-Za-z_][\w-]*)(?=[ \t]*:)"#, number),
            (#""(?:[^"\\\n]++|\\.)*+"?|'(?:[^'\\\n]++|\\.)*+'?|`(?:[^`\\]++|\\.)*+`?"#, literal),
            (#"</?[A-Za-z][\w.-]*(?=[\s/>])"#, tag),
            (#"@[A-Za-z_]\w*|\$\{?[A-Za-z_]\w*\}?"#, type),
            (#"\b(?:0x[\da-fA-F_]+|\d[\d_]*(?:\.\d+)?|true|false|nil|null|undefined|True|False|None)\b"#, number),
            (#"\b(?i:\#(keywords))\b"#, keyword),
            (#"\b[A-Za-z_]\w*(?=\()"#, function),
            (#"\b[A-Z]\w*"#, type),
        ]
        let regex = try! NSRegularExpression(pattern: patterns.map { "(\($0.0))" }.joined(separator: "|"))
        return (regex, patterns.map(\.1))
    }

    static func highlight(
        _ source: String, language: String?, font: UIFont, streamingID: String? = nil,
        paragraph: NSParagraphStyle? = nil
    ) -> NSMutableAttributedString {
        let language = language?.lowercased() ?? ""
        var base: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: UIColor.label]
        if let paragraph {
            base[.paragraphStyle] = paragraph
            base[.chatCodeBlock] = language
            base[.chatCodeSurface] = true
        }
        guard !["text", "txt", "plain", "plaintext", "log"].contains(language) else {
            return NSMutableAttributedString(string: source, attributes: base)
        }

        let key = streamingID.map { "\($0):\(language):\(font.pointSize):\(paragraph != nil)" as NSString }
        let cached = key.flatMap { prefixes.object(forKey: $0) }
        let prefix = cached.flatMap { source.utf8.starts(with: $0.string.utf8) ? $0 : nil }
        let text = source as NSString
        let result = NSMutableAttributedString(attributedString: prefix ?? NSAttributedString())
        let start = result.length
        result.append(NSAttributedString(string: text.substring(from: start), attributes: base))

        // Bound the number of attributes TextKit has to shape on large file previews.
        let end = min(result.length, 128 * 1024)
        let range = NSRange(location: start, length: end - start)
        var stable = key == nil ? 0 : text.lineRange(for: NSRange(location: end, length: 0)).location
        result.beginEditing()
        if language == "diff" || language == "patch" {
            diffLines.enumerateMatches(in: source, range: range) { match, _, _ in
                guard let range = match?.range else { return }
                let color: UIColor = switch text.substring(with: NSRange(location: range.location, length: 1)) {
                case "+": .systemGreen
                case "-": .systemRed
                default: comment
                }
                result.addAttribute(.foregroundColor, value: color, range: range)
            }
        } else {
            let tokens = switch language {
            case "html", "xml", "svg": markupTokens
            case "sql": sqlTokens
            default: hashComments.contains(language) ? hashTokens : slashTokens
            }
            tokens.regex.enumerateMatches(in: source, range: range) { match, _, _ in
                guard let match else { return }
                // Restart inside a growing fence at the last line, or at the start of
                // a multiline comment or string that reaches that line.
                if match.range.location < stable, NSMaxRange(match.range) >= stable {
                    stable = match.range.location
                }
                if let index = tokens.colors.indices.first(where: { match.range(at: $0 + 1).location != NSNotFound }) {
                    result.addAttribute(.foregroundColor, value: tokens.colors[index], range: match.range)
                }
            }
        }
        result.endEditing()
        if let key, stable - start >= 1024 {
            let saved = result.keepingPrefix(stable)
            prefixes.setObject(saved, forKey: key, cost: stable * 24)
        }
        return result
    }
}
