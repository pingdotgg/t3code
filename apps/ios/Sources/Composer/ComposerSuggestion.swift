import Foundation

struct ComposerTrigger: Equatable {
    let marker: Character
    let query: String
    let range: NSRange

    init?(text: String, selection: NSRange) {
        guard selection.length == 0, let caret = Range(selection, in: text)?.lowerBound else { return nil }
        let prefix = text[..<caret]
        let token = prefix.suffix(257).reversed().prefix { !$0.isWhitespace }.reversed()
        guard let marker = token.first else { return nil }
        let word = String(token)
        let tail = text[caret...].prefix(257).prefix { !$0.isWhitespace }
        if word.contains("#"), marker != "@", marker != "/", !marker.isCurrencySymbol,
           let match = word.firstMatch(of: #/(?:^|\p{Ps})#([\p{L}\p{N}][\p{L}\p{M}\p{N}_-]*)?$/#) {
            guard !Self.inCode(prefix) else { return nil }
            self.marker = "#"
            query = String(match.1 ?? "")
            let length = query.utf16.count + 1
            let suffix = tail.prefix(while: { $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" })
            range = NSRange(location: selection.location - length, length: length + suffix.utf16.count)
            return
        }
        guard marker == "@" || marker == "/" || marker == "$" else { return nil }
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
        if fences(prefix).open { return true }
        let line = prefix[(prefix.lastIndex(of: "\n") ?? prefix.startIndex)...]
        return line.filter { $0 == "`" }.count % 2 != 0
    }

    // Completion observes an unfinished fence. The server excludes only closed
    // blocks when it resolves explicit references in a submitted message.
    static func fences(_ text: Substring, excluding labels: [NSRange] = []) -> (closed: [Range<String.Index>], open: Bool) {
        guard text.contains("```") || text.contains("~~~") else { return ([], false) }
        var blocks: [Range<String.Index>] = []
        var fence: Substring?
        for line in text.split(separator: "\n", omittingEmptySubsequences: false) {
            let content = line.drop(while: { $0 == " " })
            // A preview can start with a code fence. The transmitted marker starts with "[".
            if !labels.isEmpty, content.hasPrefix("```") || content.hasPrefix("~~~") {
                let delimiter = NSRange(location: content.startIndex.utf16Offset(in: text), length: 3)
                if labels.contains(where: { NSIntersectionRange(delimiter, $0).length > 0 }) { continue }
            }
            if let opening = fence {
                if content.hasPrefix(opening), content.dropFirst(opening.count).allSatisfy({ $0 == opening.first || $0.isWhitespace }) {
                    blocks.append(opening.startIndex..<line.endIndex)
                    fence = nil
                }
            } else if content.hasPrefix("```") || content.hasPrefix("~~~") {
                fence = content.prefix(while: { $0 == content.first })
            }
        }
        return (blocks, fence != nil)
    }

    func replacement(in text: String, with token: String) -> (range: NSRange, text: String)? {
        guard let span = Range(range, in: text) else { return nil }
        let following = text[span.upperBound...].first
        if token.isEmpty, following == " " {
            return (NSRange(location: range.location, length: range.length + 1), "")
        }
        let separated = following?.isWhitespace == true || (marker == "#" && following?.isPunctuation == true)
        let value = separated && token.hasSuffix(" ") ? String(token.dropLast()) : token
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

enum ComposerMatches {
    struct Source: Sendable {
        let id: String
        let name: String?
        let shell: ShellSnapshot
        let tags: SidebarTags
        var older: [ThreadSummary] = []
    }

    struct ThreadMatch: Equatable, Sendable {
        let thread: ThreadSummary
        let machine: String
        let detail: String?
        let rank: Int
        let socket: Int?
        let revision: Int?
        let requiresLive: Bool
    }

    static func eligible(_ thread: ThreadSummary, linked: Bool, excluding current: String?) -> Bool {
        guard thread.archivedAt == nil, linked || thread.id != current,
              thread.raw["deletedAt"] == .null, thread.raw["delegatedFrom"] == .null,
              thread.raw["handoff"]["state"] != "departed" else { return false }
        guard thread.isNestedThread else { return true }
        let lineage = thread.raw["lineage"]
        return !linked && current != nil && lineage["sideChat"] == true &&
            lineage["parentThreadId"].string == current && thread.raw["latestUserMessageAt"] != .null
    }

    static func paths(_ query: String, cwd: String?, rpc: RPCClient) async -> [JSON] {
        guard let cwd else { return [] }
        let result = try? await rpc.call("projects.searchEntries", [
            "cwd": .string(cwd), "query": .string(query), "limit": 12
        ])
        return result?["entries"].array ?? []
    }

    // The server returns only unexpired links. A phone pairing alone does not
    // give the agent on the sending machine access to that machine's threads.
    static func links(_ response: JSON, excluding current: String) -> [String: String] {
        var result: [String: String] = [:]
        for row in response["links"].array ?? [] {
            guard let id = row["environmentId"].string, id != current, !id.isEmpty,
                  id == id.trimmingCharacters(in: .whitespacesAndNewlines),
                  let name = row["label"].string?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !name.isEmpty else { continue }
            result[id] = name
        }
        return result
    }

    @concurrent static func threads(_ sources: [Source], query: String, excluding current: String?) async -> [ThreadMatch] {
        guard !query.isEmpty else { return [] }
        var matches: [ThreadMatch] = []
        for source in sources {
            guard source.tags.hidden != nil else { continue }
            let shell = source.shell
            var rows = shell.threads
            if !source.older.isEmpty {
                // A live row wins even if the older hit has a better title or different tags.
                var seen = Set(rows.lazy.map(\.id))
                rows += source.older.filter { seen.insert($0.id).inserted }
            }
            let hidden = source.tags.hiddenIDs(in: rows, isCached: shell.isCached)
            for (index, thread) in rows.enumerated() {
                if Task.isCancelled { return [] }
                guard !hidden.contains(thread.id), eligible(thread, linked: source.name != nil, excluding: current) else { continue }
                let rank: Int
                if let found = thread.title.range(of: query, options: [.caseInsensitive, .diacriticInsensitive, .widthInsensitive]) {
                    rank = found.lowerBound != thread.title.startIndex ? 2 : found.upperBound == thread.title.endIndex ? 0 : 1
                } else if thread.id.localizedStandardContains(query) || thread.branch?.localizedStandardContains(query) == true {
                    rank = 3
                } else { continue }
                let detail = source.name ?? shell.projects.first { $0.id == thread.projectId }?.title
                matches.append(ThreadMatch(thread: thread, machine: source.id, detail: detail, rank: rank,
                                           socket: shell.synchronizedSocketID, revision: shell.searchRevision,
                                           requiresLive: source.name != nil || index >= shell.threads.count))
            }
        }
        return topThreads(matches)
    }

    static func topThreads(_ matches: [ThreadMatch]) -> [ThreadMatch] {
        Array(matches.sorted {
            if $0.rank != $1.rank { return $0.rank < $1.rank }
            let first = $0.thread.updatedAt ?? .distantPast
            let second = $1.thread.updatedAt ?? .distantPast
            if first != second { return first > second }
            return ($0.machine, $0.thread.id) < ($1.machine, $1.thread.id)
        }.prefix(5))
    }

    static func projects(_ projects: [Project], query: String, scratchRoot: String?) -> [Project] {
        guard !query.isEmpty else { return [] }
        return Array(projects.lazy.filter { project in
            let name = project.workspaceRoot.split { $0 == "/" || $0 == "\\" }.last.map(String.init) ?? ""
            return project.raw["archivedAt"] == .null && !project.workspaceRoot.isEmpty &&
                !project.isScratch(root: scratchRoot) &&
                (project.title.localizedStandardContains(query) || name.localizedStandardContains(query))
        }.prefix(5))
    }

    static func repository(_ project: Project) -> String? {
        let identity = project.raw["repositoryIdentity"]
        if let name = identity["displayName"].string ?? identity["origin"]["displayName"].string, !name.isEmpty { return name }
        guard let key = identity["canonicalKey"].string ?? identity["origin"]["canonicalKey"].string,
              !key.contains("://"), let slash = key.firstIndex(of: "/") else { return nil }
        let path = key[key.index(after: slash)...]
        return path.contains("/") ? String(path) : nil
    }

    @concurrent static func pullRequests(_ query: String, project: Project, links: [JSON], rpc: RPCClient?) async -> [JSON] {
        let repository = repository(project)
        let numeric = query.allSatisfy { $0.isASCII && $0.isNumber }
        let number = numeric ? Int(query) : nil
        var request: JSON = ["projectId": .string(project.id), "state": "all", "limit": 200]
        if !numeric { request["query"] = .string(query) }
        let response = try? await rpc?.call("pullRequests.list", request)
        func inProject(_ entry: JSON) -> Bool {
            // The project shell can arrive before repository enrichment.
            guard entry["projectId"].string == project.id, let path = entry["repository"].string, !path.isEmpty else { return false }
            return repository == nil || path.lowercased() == repository?.lowercased()
        }
        var entries = (response?["entries"].array ?? []).filter(inProject)
        if let repository, let number, number > 0, number <= 9_007_199_254_740_991, !Task.isCancelled,
           !entries.contains(where: { $0["number"].int == number }),
           let exact = try? await rpc?.call("pullRequests.detail", [
                "projectId": .string(project.id), "repository": .string(repository), "number": .number(Double(number))
           ]), inProject(exact), exact["number"].int == number {
            entries.insert(exact, at: 0)
        }
        let linked = links.compactMap { link -> JSON? in
            guard link["source"] != "stack-dismissed", link["snapshot"].object != nil else { return nil }
            var entry = link["snapshot"]
            for key in ["repository", "number", "url"] { entry[key] = link[key] }
            entry["projectId"] = .string(project.id)
            entry["updatedAt"] = entry["updatedAt"] == .null ? link["linkedAt"] : entry["updatedAt"]
            return entry
        }
        func key(_ entry: JSON) -> String {
            let host = ReviewItem.webURL(entry["url"])?.host ?? ""
            let repo = entry["repository"].string ?? ""
            return "\(host)/\(repo)#\(entry["number"].int ?? 0)".lowercased()
        }
        let favorites = Set(linked.map(key))
        var seen = Set<String>()
        let sorted = (entries + linked).filter { entry in
            guard let id = entry["number"].int, id > 0, let title = entry["title"].string,
                  let head = entry["headBranch"].string, let base = entry["baseBranch"].string,
                  ReviewItem.webURL(entry["url"]) != nil else { return false }
            if numeric {
                guard query.isEmpty || id == number || String(id).contains(query) else { return false }
            } else if !"\(title) \(head) \(base)".localizedStandardContains(query) { return false }
            return seen.insert(key(entry)).inserted
        }.sorted { left, right in
            let exact = left["number"].int == number
            if exact != (right["number"].int == number) { return exact }
            let preferred = favorites.contains(key(left))
            if preferred != favorites.contains(key(right)) { return preferred }
            return (left["updatedAt"].string ?? "") > (right["updatedAt"].string ?? "")
        }
        return Array(sorted.prefix(20))
    }
}
