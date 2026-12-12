import Foundation

struct ThreadSearchQuery {
    let text: String
    let findText: String
    let terms: [String]
    let exact: Bool

    init(_ query: String) {
        if query.isEmpty {
            text = ""
            findText = ""
            terms = []
            exact = false
            return
        }
        text = Self.trim(query)
        let unquoted = text.trimmingCharacters(in: Self.quotes)
        let words = unquoted.split(whereSeparator: \.isWhitespace).map(String.init)
        findText = words.joined(separator: " ")
        exact = text.utf16.count > 2 && text.first.map(Self.doubleQuotes.contains) == true &&
            text.last.map(Self.doubleQuotes.contains) == true
        terms = exact && !words.isEmpty ? [findText] : words
    }

    // Activity can change the rank of a result between reading it and tapping it.
    // Keep surviving matches in place and append late hits in their ranked order.
    static func keepingOrder<ID: Hashable>(_ results: [ID], after previous: [ID]) -> [ID] {
        guard !previous.isEmpty, previous != results else { return results }
        var remaining = Set(results)
        let existing = previous.filter { remaining.remove($0) != nil }
        return existing + results.filter(remaining.contains)
    }

    private var searchMessages: Bool {
        findText.split(separator: " ").contains { word in
            let scalars = word.precomposedStringWithCanonicalMapping.lowercased().unicodeScalars
            if scalars.count >= 3 { return true }
            // As in messageSearchTokens, two Chinese, Japanese or Korean characters can be a word.
            return scalars.count == 2 && scalars.contains { Self.startsWord($0) || (0xac00...0xd7af).contains($0.value) }
        }
    }

    private static func startsWord(_ scalar: Unicode.Scalar) -> Bool {
        switch scalar.value {
        case 0x3040...0x30ff, 0x3400...0x4dbf, 0x4e00...0x9fff, 0xf900...0xfaff: true
        default: false
        }
    }

    func contains(_ term: String, in field: String) -> Bool {
        guard exact else { return field.localizedStandardContains(term) }
        guard !term.isEmpty, !field.isEmpty else { return false }
        let text = field.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        func boundary(_ index: String.Index) -> Bool {
            guard index > text.startIndex, index < text.endIndex else { return true }
            let left = text[text.index(before: index)]
            let right = text[index]
            return !(left.isLetter || left.isNumber) || !(right.isLetter || right.isNumber) ||
                left.isLowercase && right.isUppercase || right.unicodeScalars.contains(where: Self.startsWord)
        }
        var start = text.startIndex
        while let range = text.range(of: term, options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive],
                                     range: start..<text.endIndex, locale: .current) {
            if boundary(range.lowerBound) && boundary(range.upperBound) { return true }
            guard range.lowerBound < text.endIndex else { return false }
            start = text.index(after: range.lowerBound)
        }
        return false
    }

    private static let doubleQuotes = "\"“”"
    private static let quotes = CharacterSet.whitespacesAndNewlines.union(.init(charactersIn: "\"'\u{60}“”‘’"))

    // The host counts JavaScript string units. Keep a whole character at the boundary.
    static func trim(_ query: String) -> String {
        let text = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard text.utf16.count > 200 else { return text }
        var budget = 200
        return text.prefix { character in
            budget -= character.utf16.count
            return budget >= 0
        }.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    // An excerpt can end before the last search term. In the chat, require all of them.
    func highlights(in source: String, requireAll: Bool = false) -> [NSRange] {
        var ranges: [NSRange] = []
        var seen = Set<String>()
        for term in terms where seen.insert(term).inserted {
            let count = ranges.count
            let query = TimelineQuery(text: term, options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive],
                                      matchStart: false, matchEnd: false)
            // A short word can repeat thousands of times in a long reply.
            // Always include the first occurrence of each remaining term.
            query.visit(in: source) { range in
                ranges.append(range)
                return ranges.count < 128
            }
            if requireAll && ranges.count == count { return [] }
        }
        return ranges.sorted { $0.location < $1.location }
    }

    func input(before: String?, projectIDs: Set<String>?, environmentLabel: String?) -> JSON? {
        guard !terms.isEmpty, text.utf16.count >= 2, projectIDs?.isEmpty != true, searchMessages || before != nil else { return nil }
        var input: JSON = ["query": .string(text)]
        // The cut in a shell snapshot tells us the host supports the extended search contract.
        if let before {
            input["olderSettledBefore"] = .string(before)
            if let projectIDs { input["projectIds"] = .array(projectIDs.sorted().map(JSON.string)) }
            if let environmentLabel { input["environmentLabel"] = .string(environmentLabel) }
            if !searchMessages { input["titlesOnly"] = true }
        }
        return input
    }
}
