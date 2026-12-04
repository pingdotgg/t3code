import Foundation

struct ConversationLink: Equatable {
    let environmentID: String?
    let threadID: String?
    let alternateThreadID: String?
    let text: String?
    let removedHiddenCharacters: Bool
    let repository: String?
    let pullRequestNumber: Int?
    let provider: String?
    let model: String?

    enum Problem: LocalizedError {
        case malformed, tooLong, hidden, missingPrompt, repository

        var errorDescription: String? {
            switch self {
            case .malformed: String(localized: "This T3 Code link is invalid.")
            case .tooLong: String(localized: "This prompt is longer than 8,000 characters.")
            case .hidden: String(localized: "The prompt contains only hidden characters.")
            case .missingPrompt: String(localized: "This link has no prompt.")
            case .repository: String(localized: "Check the repository or pull request in the link.")
            }
        }
    }

    init?(_ url: URL) throws {
        guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let scheme = components.scheme?.lowercased(), let host = components.host?.lowercased(),
              components.user == nil, components.password == nil else { return nil }
        let hosted = scheme == "https" && host == "app.t3.codes" && (components.port == nil || components.port == 443)
        let native = ["t3code", "t3code-native", "t3code-dev", "t3code-preview"].contains(scheme)
        guard hosted || (components.port == nil && (native || scheme == "t3-thread")) else { return nil }
        guard url.absoluteString.utf8.count <= 128_000 else { throw Problem.tooLong }
        let path = components.percentEncodedPath
        if scheme == "t3-thread" {
            // Custom thread IDs can themselves contain percent escapes. Prefer the literal ID.
            guard host == "v1" || host == "v2", path.hasPrefix("/") else { return nil }
            let parts = path.dropFirst().split(separator: "/", maxSplits: host == "v1" ? 0 : 1, omittingEmptySubsequences: false)
            guard parts.count == (host == "v1" ? 1 : 2), let last = parts.last else { throw Problem.malformed }
            environmentID = host == "v2" ? try Self.id(String(parts[0])) : nil
            let literal = try Self.id(String(last))
            threadID = literal
            let decoded = try? Self.id(literal.removingPercentEncoding)
            alternateThreadID = decoded == literal ? nil : decoded
            text = nil
            removedHiddenCharacters = false
            repository = nil
            pullRequestNumber = nil
            provider = nil
            model = nil
            return
        }

        var parts = path.split(separator: "/", omittingEmptySubsequences: false).dropFirst()
        if parts.last == "" { parts = parts.dropLast() }
        if native { parts = ([Substring(host)] + parts)[...] }
        if parts.count == 1, parts.first == "new" {
            environmentID = nil
            threadID = nil
        } else {
            if parts.first == "threads" { parts = parts.dropFirst() }
            else if !hosted || components.queryItems?.contains(where: { $0.name == "prompt" }) != true { return nil }
            guard parts.count == 2 else { return nil }
            environmentID = try Self.id(parts.first?.removingPercentEncoding)
            threadID = try Self.id(parts.last?.removingPercentEncoding)
        }
        alternateThreadID = nil
        // URLSearchParams writes spaces as +. Decode those before URLComponents decodes literal %2B.
        components.percentEncodedQuery = components.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%20")
        var fields: [String: String] = [:]
        for item in components.queryItems ?? [] where ["prompt", "repo", "pr", "provider", "model"].contains(item.name) {
            guard fields[item.name] == nil, let value = item.value else { throw Problem.malformed }
            fields[item.name] = value
        }
        let raw = fields["prompt"] ?? ""
        guard raw.utf16.count <= 8_000 else { throw Problem.tooLong }
        let cleaned = Self.clean(raw)
        removedHiddenCharacters = cleaned.removed
        if cleaned.text.isEmpty, cleaned.removed { throw Problem.hidden }
        text = cleaned.text.isEmpty ? nil : cleaned.text
        if threadID != nil {
            repository = nil
            pullRequestNumber = nil
            provider = nil
            model = nil
        } else if let pr = fields["pr"] {
            (repository, pullRequestNumber) = try Self.github(pr, pullRequest: true)
            provider = nil
            model = nil
        } else {
            guard text != nil else { throw Problem.missingPrompt }
            repository = try fields["repo"].map { try Self.github($0, pullRequest: false).0 }
            pullRequestNumber = nil
            provider = fields["provider"]?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            model = fields["model"]?.trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }

    private static func id(_ value: String?) throws -> String {
        guard let value, !value.isEmpty, value != ".", value != "..", value.utf8.count <= 4096,
              value.rangeOfCharacter(from: .controlCharacters) == nil, clean(value).text == value else {
            throw Problem.malformed
        }
        return value
    }

    private static func github(_ value: String, pullRequest: Bool) throws -> (String, Int?) {
        let value = value.trimmingCharacters(in: .whitespacesAndNewlines)
        var parts: [Substring]
        if let url = URLComponents(string: value), let host = url.host?.lowercased() {
            guard ["http", "https"].contains(url.scheme?.lowercased()), ["github.com", "www.github.com"].contains(host),
                  url.user == nil, url.password == nil, url.port == nil else { throw Problem.repository }
            parts = Array(url.percentEncodedPath.split(separator: "/", omittingEmptySubsequences: false).dropFirst())
            if parts.last == "" { parts.removeLast() }
            if pullRequest {
                guard parts.count >= 4, parts[2] == "pull" else { throw Problem.repository }
                parts = [parts[0], parts[1], parts[3]]
            }
        } else {
            parts = value.split(separator: "/", omittingEmptySubsequences: false)
            if pullRequest, parts.count == 2 {
                parts = [parts[0]] + parts[1].split(separator: "#", omittingEmptySubsequences: false)
            }
        }
        guard parts.count == (pullRequest ? 3 : 2),
              parts[0].wholeMatch(of: #/[A-Za-z0-9][A-Za-z0-9-]{0,38}/#) != nil else { throw Problem.repository }
        let name = parts[1].lowercased().hasSuffix(".git") ? parts[1].dropLast(4) : parts[1]
        guard name.wholeMatch(of: #/[A-Za-z0-9._-]{1,100}/#) != nil, name.contains(where: { $0 != "." }) else {
            throw Problem.repository
        }
        let repo = "\(parts[0])/\(name)"
        guard pullRequest else { return (repo, nil) }
        guard parts[2].wholeMatch(of: #/[0-9]+/#) != nil, let number = Int(parts[2]),
              number > 0, number <= 9_007_199_254_740_991 else { throw Problem.repository }
        return (repo, number)
    }

    // Match packages/shared/src/promptLinks.ts. Review and insert the same plain text.
    private static func clean(_ value: String) -> (text: String, removed: Bool) {
        var removed = false
        let normalized = value.replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
            .replacingOccurrences(of: "\u{2028}", with: "\n")
            .replacingOccurrences(of: "\u{2029}", with: "\n")
        let visible = Array(normalized.unicodeScalars.filter { scalar in
            switch scalar.value {
            case 0...8, 11...12, 14...31, 127...159, 0xAD, 0x34F, 0x61C, 0x115F, 0x1160,
                 0x17B4, 0x17B5, 0x180B...0x180F, 0x200B, 0x200C, 0x200E, 0x200F,
                 0x202A...0x202E, 0x2060...0x206F, 0x3164, 0xFE00...0xFE0D, 0xFEFF,
                 0xFFA0, 0xFFF0...0xFFFB, 0x1BCA0...0x1BCA3, 0x1D173...0x1D17A, 0xE0000...0xE0FFF:
                removed = true
                return false
            default: return true
            }
        })
        func emoji(_ i: Int) -> Bool {
            guard visible.indices.contains(i) else { return false }
            switch visible[i].value {
            case 0x1F000...0x1FAFF, 0x2190...0x2BFF, 0xFE0F: return true
            default: return false
            }
        }
        var result = ""
        for (i, scalar) in visible.enumerated() {
            if scalar.value == 0x200D && !(emoji(i - 1) && emoji(i + 1)) { removed = true }
            else { result.unicodeScalars.append(scalar) }
        }
        return (result.trimmingCharacters(in: .whitespacesAndNewlines), removed)
    }
}
