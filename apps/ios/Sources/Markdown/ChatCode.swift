import UIKit

extension NSAttributedString.Key {
    static let chatCodeBlock = Self("t3.codeBlock")
    static let chatInlineCode = Self("t3.inlineCode")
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

    private static func ink(light: Int, dark: Int) -> UIColor {
        let day = UIColor(rgb: light), night = UIColor(rgb: dark)
        return UIColor { $0.userInterfaceStyle == .dark ? night : day }
    }

    static let inline = ink(light: 0x253a51, dark: 0xcce0f2)
    private static let keyword = ink(light: 0xa22235, dark: 0xff858c)
    private static let literal = ink(light: 0x1d4c78, dark: 0xa6d6ff)
    private static let label = ink(light: 0x076557, dark: 0x6ed9c2)
    private static let number = ink(light: 0x1556a0, dark: 0x78bfff)
    private static let function = ink(light: 0x70419a, dark: 0xd1a8ff)
    private static let type = ink(light: 0x87450e, dark: 0xffb870)
    private static let tag = ink(light: 0x2c641c, dark: 0x7de887)
    private static let comment = ink(light: 0x515b66, dark: 0xa4afba)

    private static let blockComment = #"/\*(?:[^*]++|\*(?!/))*+(?:\*/|\z)"#
    private static let slashComment = #"//[^\n]*|"# + blockComment
    private static let hashComment = #"#[^\n]*"#
    private static let diffLines = try! NSRegularExpression(pattern: #"(?m)^(?:[+-]|@@).*"#)
    // Group adjacent indented lines into one paragraph style run.
    private static let indentedLines = try! NSRegularExpression(pattern: #"(?ms)^[ \t].*?(?=^[^ \t]|\z)"#)

    private static let swiftTokens = tokens(keywords: """
        actor|any|as|associatedtype|async|await|break|case|catch|class|continue|default|defer|deinit|do|else|\
        enum|extension|fallthrough|fileprivate|final|for|func|get|guard|if|import|in|init|inout|internal|\
        is|isolated|let|mutating|nonisolated|open|operator|override|private|protocol|public|repeat|required|\
        rethrows|return|self|Self|set|some|static|struct|subscript|super|switch|throw|throws|try|typealias|var|where|while
        """, values: "true|false|nil")

    private static let javascriptKeywords = """
        as|async|await|break|case|catch|class|const|continue|debugger|default|delete|do|else|export|extends|\
        finally|for|from|function|if|import|in|instanceof|let|new|of|return|static|super|switch|this|throw|\
        try|typeof|var|void|while|with|yield
        """
    private static let typescriptKeywords = javascriptKeywords + """
        |abstract|declare|enum|implements|infer|interface|keyof|namespace|override|private|protected|public|readonly|satisfies|type
        """
    private static let jsValues = "true|false|null|undefined"
    private static let javascriptTokens = tokens(keywords: javascriptKeywords, values: jsValues, tags: true)
    private static let typescriptTokens = tokens(keywords: typescriptKeywords, values: jsValues, tags: true)

    private static let pythonTokens = tokens(comment: hashComment, keywords: """
        and|as|assert|async|await|break|case|class|continue|def|del|elif|else|except|finally|for|from|global|\
        if|import|in|is|lambda|match|nonlocal|not|or|pass|raise|return|try|while|with|yield
        """, values: "True|False|None")

    private static let rustTokens = tokens(keywords: """
        as|async|await|break|const|continue|crate|dyn|else|enum|extern|fn|for|if|impl|in|let|loop|match|\
        mod|move|mut|pub|ref|return|self|Self|static|struct|super|trait|type|unsafe|use|where|while
        """)

    private static let goTokens = tokens(keywords: """
        break|case|chan|const|continue|default|defer|else|fallthrough|for|func|go|goto|if|import|\
        interface|map|package|range|return|select|struct|switch|type|var
        """, values: "true|false|nil")

    private static let shellTokens = tokens(
        comment: hashComment, keywords: "case|do|done|elif|else|esac|export|fi|for|function|if|in|local|return|then|until|while"
    )

    private static let sqlTokens = tokens(comment: #"--[^\n]*|"# + blockComment, keywords: """
        (?i:all|alter|and|as|asc|by|case|create|cross|delete|desc|distinct|drop|else|end|exists|from|full|\
        group|having|in|index|inner|insert|into|is|join|left|like|limit|not|offset|on|or|order|outer|\
        returning|right|select|set|table|then|union|update|values|when|where|with)
        """, values: "(?i:true|false|null)")

    private static let jsonTokens = tokens(values: "true|false|null")
    private static let configTokens = tokens(comment: hashComment, values: "true|false|null")
    private static let markupTokens = tokens(comment: #"<!--(?:[^-]++|-(?!->))*+(?:-->|\z)"#, tags: true)

    private static let commonKeywords = """
        actor|as|async|await|break|case|catch|class|const|continue|def|default|defer|do|else|end|enum|export|\
        extends|extension|fallthrough|final|finally|fn|for|from|func|function|go|guard|if|implements|import|in|\
        init|interface|internal|is|let|match|mut|new|of|override|package|private|protected|protocol|pub|public|\
        raise|repeat|return|self|some|static|struct|super|switch|this|throw|throws|try|type|typeof|var|void|while|with|yield
        """
    private static let commonValues = "true|false|nil|null|undefined|True|False|None"
    private static let fallbackTokens = tokens(keywords: commonKeywords, values: commonValues, tags: true)
    private static let hashTokens = tokens(comment: hashComment, keywords: commonKeywords, values: commonValues)

    private static func tokens(
        comment pattern: String = slashComment, keywords: String? = nil, values: String = "true|false", tags: Bool = false
    ) -> (regex: NSRegularExpression, colors: [UIColor]) {
        var patterns: [(String, UIColor)] = [(pattern, comment)]
        if let keywords {
            patterns.append((#"\b(?:\#(keywords))\b"#, keyword))
        }
        patterns += [
            (#"\b(?:0x[\da-fA-F_]+|\d[\d_]*(?:\.\d+)?|\#(values))\b"#, number),
            (#"(?:"(?:[^"\\\n]++|\\.)*+"|'(?:[^'\\\n]++|\\.)*+'|\b[A-Za-z_][\w-]*)(?=[ \t]*:(?!:))"#, label),
            (#""(?:[^"\\\n]++|\\.)*+"?|'(?:[^'\\\n]++|\\.)*+'?|`(?:[^`\\]++|\\.)*+`?"#, literal),
        ]
        if tags {
            patterns.append((#"</?[A-Za-z][\w.-]*(?=[\s/>])"#, tag))
        }
        if keywords != nil {
            patterns += [
                (#"@[A-Za-z_]\w*|\$\{?[A-Za-z_]\w*\}?"#, type),
                (#"\b[A-Za-z_]\w*(?=\()"#, function),
                (#"\b[A-Z]\w*"#, type),
            ]
        }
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
        let plain = ["text", "txt", "plain", "plaintext", "log"].contains(language)
        if plain && paragraph == nil {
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
        let range = NSRange(location: start, length: max(0, end - start))
        var stable = key == nil ? 0 : text.lineRange(for: NSRange(location: text.length, length: 0)).location
        result.beginEditing()
        // Word wrapping can leave the indentation alone on the first row.
        // A cached multiline token can end the prefix partway through a paragraph.
        if let paragraph, paragraph.lineBreakMode == .byWordWrapping {
            let indented = NSMutableParagraphStyle()
            indented.setParagraphStyle(paragraph)
            indented.lineBreakMode = .byCharWrapping
            let first = text.paragraphRange(for: NSRange(location: start, length: 0)).location
            indentedLines.enumerateMatches(in: source, range: NSRange(first..<text.length)) { match, _, _ in
                if let match { result.addAttribute(.paragraphStyle, value: indented, range: match.range) }
            }
        }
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
        } else if !plain {
            let tokens = switch language {
            case "swift": swiftTokens
            case "js", "jsx", "mjs", "cjs", "javascript": javascriptTokens
            case "ts", "tsx", "mts", "cts", "typescript": typescriptTokens
            case "py", "pyi", "python", "python3": pythonTokens
            case "rs", "rust": rustTokens
            case "go", "golang": goTokens
            case "bash", "sh", "zsh", "shell": shellTokens
            case "sql", "sqlite", "mysql", "postgres", "postgresql": sqlTokens
            case "json", "jsonc", "json5": jsonTokens
            case "yaml", "yml", "toml": configTokens
            case "html", "xml", "svg": markupTokens
            case "ruby", "rb", "r", "perl": hashTokens
            default: fallbackTokens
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
