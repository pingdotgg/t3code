import Foundation

// Paths belong to the remote host. URL.standardizedFileURL would expand ~ on the phone.
struct HostFolder: Equatable {
    let path: String
    let directory: String
    let filter: String

    init?(_ input: String) {
        var path = input.trimmingCharacters(in: .whitespacesAndNewlines)
        if path.count >= 2, path.first == path.last, path.first == "\"" || path.first == "'" {
            path = String(path.dropFirst().dropLast())
        }
        guard !path.isEmpty, path.utf16.count <= 4096,
              path.rangeOfCharacter(from: .controlCharacters) == nil else { return nil }
        let drive = path.range(of: #"^[A-Za-z]:(?:[/\\]|$)"#, options: .regularExpression) != nil
        if drive || path.hasPrefix("\\\\") || path.hasPrefix("~\\") {
            path = path.replacingOccurrences(of: "\\", with: "/")
        }
        if path == "~" || (drive && path.count == 2) { path += "/" }
        guard drive || path.hasPrefix("/") || path.hasPrefix("~/"),
              let slash = path.lastIndex(of: "/") else { return nil }
        self.path = path
        directory = String(path[...slash])
        filter = String(path[path.index(after: slash)...])
    }

    static func asDirectory(_ path: String) -> String {
        path.hasSuffix("/") || path.hasSuffix("\\") ? path : path + "/"
    }

    var parent: String? {
        if !filter.isEmpty { return directory }
        if path.hasPrefix("//"), path.split(separator: "/").count <= 2 { return nil }
        let trimmed = path.dropLast()
        guard let slash = trimmed.lastIndex(of: "/") else { return nil }
        return String(trimmed[...slash])
    }

    var comparablePath: String {
        let trimmed = path.hasSuffix("/") ? String(path.dropLast()) : path
        return trimmed.hasPrefix("//") || trimmed.dropFirst().first == ":" ? trimmed.lowercased() : trimmed
    }

    // Changing a branch also affects agents in a subfolder of the checkout.
    // Host paths must stay lexical because the phone cannot resolve host symlinks.
    static func contains(file: String?, in checkout: String, under root: String) -> Bool {
        func components(_ path: String) -> [Substring]? {
            guard let folder = HostFolder(path) else { return nil }
            var parts: [Substring] = []
            for part in folder.comparablePath.split(separator: "/") where part != "." {
                if part == ".." {
                    guard parts.popLast() != nil else { return nil }
                } else { parts.append(part) }
            }
            return parts
        }
        guard let target = components(asDirectory(checkout) + (file ?? "")),
              let directory = components(root) else { return true }
        return target.starts(with: directory) || (file == nil && directory.starts(with: target))
    }

    struct Entry: Equatable {
        var name: String
        var path: String

        init?(json: JSON) {
            guard let name = json["name"].string, let path = json["fullPath"].string else { return nil }
            self.name = name
            self.path = path
        }
    }

    func matches(in entries: [Entry]) -> [Entry] {
        if filter.isEmpty { return entries.filter { !$0.name.hasPrefix(".") } }
        var prefixes: [Entry] = []
        var others: [Entry] = []
        for entry in entries where !entry.name.hasPrefix(".") || filter.hasPrefix(".") {
            guard let match = entry.name.range(of: filter, options: [.caseInsensitive, .diacriticInsensitive]) else { continue }
            if match.lowerBound == entry.name.startIndex { prefixes.append(entry) }
            else { others.append(entry) }
        }
        return prefixes + others
    }
}

struct CloneSource {
    let remote: String
    let name: String

    static func urls(_ repository: JSON) -> [String] {
        var urls: [String] = []
        for key in ["url", "sshUrl"] {
            guard let value = repository[key].string, let source = CloneSource(value),
                  !urls.contains(source.remote) else { continue }
            urls.append(source.remote)
        }
        return urls
    }

    init?(_ input: String) {
        let value = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty, !value.contains(where: \.isWhitespace) else { return nil }
        if value.range(of: #"^[\w.-]+/[\w.-]+$"#, options: .regularExpression) != nil {
            remote = "https://github.com/" + value
        } else if value.range(of: #"^(?:https?://|ssh://|git://|[^/@:]+@[^/:]+:).+"#, options: .regularExpression) != nil {
            remote = value
        } else {
            return nil
        }
        let repositoryPath: String
        if remote.contains("://") {
            guard let url = URL(string: remote), url.host != nil else { return nil }
            repositoryPath = url.path
        } else {
            repositoryPath = String(remote.drop(while: { $0 != ":" }).dropFirst())
        }
        guard let last = repositoryPath.split(separator: "/").last else { return nil }
        let name = last.hasSuffix(".git") ? String(last.dropLast(4)) : String(last)
        guard !name.isEmpty, name != ".", name != "..", !name.contains("\\") else { return nil }
        self.name = name
    }
}
