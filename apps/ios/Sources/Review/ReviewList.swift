import Foundation

enum ReviewScope: Codable, Equatable {
    case machine(String)
    case project(MachineInbox.ProjectSelection)
}

struct ReviewListFilters: Codable, Equatable {
    var scope: ReviewScope?
    var query = ""
    var state = "open"
    var involvement = "all"
    var sort = "updated"
    var labels: Set<String> = []
    var assignee: String?
    var values: [ReviewListQualifier: String] = [:]

    var trimmed: Self {
        var result = self
        result.query = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return result
    }

    mutating func set(_ field: ReviewListQualifier, _ value: String?) {
        query = ReviewListQuery(query).removing(field, from: query)
        values[field] = value
    }

    func request(_ kind: ReviewKind, projectID: String?, next: ReviewList.Page? = nil, refresh: Bool = false) -> JSON {
        let parsed = kind == .pullRequest ? ReviewListQuery(query, menu: self) : nil
        var input = kind.list(projectID: projectID, state: state, involvement: involvement,
                              search: parsed?.text ?? reviewListText(query), cursors: next?.cursors, refresh: refresh)
        if let next { input["limit"] = .number(Double(next.limit)) }
        if let parsed {
            input["filters"] = parsed.payload
        } else {
            if !labels.isEmpty { input["labels"] = .array(labels.sorted().prefix(20).map(JSON.string)) }
            if let assignee { input["assignee"] = .string(assignee) }
            if sort == "created" { input["sort"] = "created" }
        }
        return input
    }
}

struct ReviewList {
    struct Page: Equatable {
        let limit: Int
        let cursors: JSON?
    }

    private struct Row {
        let item: ReviewItem
        let entry: JSON
        let date: Date
    }

    struct Entry {
        let machine: String
        let item: ReviewItem
        let date: Date
    }

    // References, viewer identities and continuation cursors are local to one server.
    static func combined(_ lists: [String: Self], oldestFirst: Bool) -> [Entry] {
        var entries: [Entry] = []
        for (machine, list) in lists {
            for row in list.visible {
                entries.append(Entry(machine: machine, item: row.item, date: row.date))
            }
        }
        if lists.count > 1 {
            entries.sort {
                if $0.date != $1.date { return oldestFirst ? $0.date < $1.date : $0.date > $1.date }
                if $0.machine != $1.machine { return $0.machine < $1.machine }
                return $0.item.key < $1.item.key
            }
        }
        return entries
    }

    private var rows: [Row] = []
    private var visible: [Row] = []
    private(set) var pagesLoaded = 0
    var items: [ReviewItem] { visible.map(\.item) }
    private(set) var next: Page?
    private(set) var scopes: [JSON] = []
    private var hosts: [JSON] = []
    private var viewers: JSON = [:]
    private var firstNotice: String?
    var notice: String?

    func issueScopes(for capability: String) -> [JSON] {
        scopes.filter { scope in
            hosts.contains { host in
                host["configured"].bool == true && host["capabilities"][capability].bool == true &&
                    host["tracker"] == scope["tracker"] &&
                    host["host"].string?.lowercased() == scope["host"].string?.lowercased()
            }
        }
    }

    func suggestions(_ field: String) -> [JSON] {
        if field == "authors" { return rows.map { $0.entry["author"] } }
        return rows.flatMap { $0.entry[field].array ?? [] }
    }

    mutating func receive(_ result: JSON, kind: ReviewKind, projectIDs: Set<String>?, filters: ReviewListFilters,
                          page: Page? = nil) {
        // Hosts can predate multi-project filters or cap their size. Scope every page locally too.
        func included(_ row: JSON) -> Bool {
            guard let projectIDs else { return true }
            return row["projectId"].string.map(projectIDs.contains) == true
        }
        let entries = (result["entries"].array ?? []).filter(included)
        let providers = result[kind == .issue ? "trackers" : "providers"].array ?? []
        let failure = result["errors"].array?.first?["message"].string ??
            providers.first { $0["configured"].bool == false }?["detail"].string
        if page == nil {
            self = Self()
            firstNotice = failure
        }
        pagesLoaded += 1
        notice = failure ?? firstNotice
        for host in providers where !hosts.contains(host) { hosts.append(host) }
        for (host, viewer) in result["viewers"].object ?? [:] { viewers[host] = viewer }
        if kind == .issue {
            for entry in result["scopes"].array ?? entries where included(entry) {
                let scope: JSON = ["projectId": entry["projectId"], "host": entry["host"],
                                   "tracker": entry["tracker"], "scope": entry["scope"]]
                if !scopes.contains(scope) { scopes.append(scope) }
            }
        }

        var byRef = Dictionary(uniqueKeysWithValues: rows.map { ($0.item.reference, $0) })
        let dateKey = filters.sort == "created" ? "createdAt" : "updatedAt"
        for entry in entries {
            guard let item = ReviewItem(entry, kind: kind) else { continue }
            if let held = byRef[item.reference], (held.entry["observedAt"].double ?? 0) > (entry["observedAt"].double ?? 0) {
                continue
            }
            byRef[item.reference] = Row(item: item, entry: entry, date: entry[dateKey].workspaceDate ?? .distantPast)
        }
        rows = byRef.values.sorted {
            if $0.date == $1.date { return $0.item.key < $1.item.key }
            return filters.sort == "oldest" ? $0.date < $1.date : $0.date > $1.date
        }
        if kind == .issue {
            let query = reviewListText(filters.query).lowercased()
            visible = rows.filter { row in
                let host = hosts.first { $0["tracker"] == row.entry["tracker"] && $0["host"] == row.entry["host"] }
                return query.isEmpty || host?["capabilities"]["search"].bool == true ||
                    row.item.title.lowercased().contains(query) || row.item.key.lowercased().contains(query)
            }
        } else {
            let parsed = ReviewListQuery(filters.query, menu: filters)
            let localHosts = Set(hosts.filter { $0["searchesOnHost"].bool != true }.compactMap { $0["host"].string })
            visible = rows.filter { row in
                let host = row.entry["host"].string ?? ""
                return parsed.matches(row.entry, filters: filters, viewer: viewers[host].string,
                                      localSearch: localHosts.contains(host))
            }
        }

        let nextCursors = result["nextCursors"]
        let limit = page?.limit ?? 40
        if nextCursors.object?.isEmpty == false && (nextCursors != page?.cursors || failure != nil) {
            next = Page(limit: 40, cursors: nextCursors)
        } else if kind == .pullRequest && result["truncated"].bool == true && limit < 500 {
            next = Page(limit: min(limit + 40, 500), cursors: nil)
        } else {
            next = nil
        }
    }
}

private extension ReviewListQuery {
    func matches(_ entry: JSON, filters: ReviewListFilters, viewer: String?, localSearch: Bool) -> Bool {
        if filters.state != "all" && entry["state"].string != filters.state { return false }
        let author = entry["author"]["login"].string?.lowercased()
        if filters.involvement == "reviewing" && entry["viewerReviewRequested"].bool != true { return false }
        if filters.involvement == "authored" && (viewer == nil || author != viewer?.lowercased()) { return false }
        if let requested = values[.author] {
            let login = Self.isViewer(requested) ? viewer ?? requested : requested
            if author != login.lowercased() { return false }
        }
        if let draft = values[.draft], (entry["isDraft"].bool == true) != (draft == "only") { return false }
        if let review = values[.review], let decision = entry["reviewDecision"].string, decision != review { return false }
        if let checks = values[.checks], let status = entry["checksState"].string, status != checks { return false }
        let names = entry["labels"].array?.compactMap { $0["name"].string?.lowercased() } ?? []
        let available = Set(names)
        if labels.contains(where: { !$0.contains { available.contains($0.lowercased()) } }) { return false }
        if excluded.contains(where: { available.contains($0.lowercased()) }) { return false }
        guard localSearch, !text.isEmpty else { return true }
        let fields = ["repository", "title", "headBranch", "baseBranch"].compactMap { entry[$0].string }
        let haystack = (fields + [author ?? "", "#\(entry["number"].int ?? 0)"] + names)
            .joined(separator: " ").precomposedStringWithCanonicalMapping.lowercased()
        return text.precomposedStringWithCanonicalMapping.lowercased().split(whereSeparator: \.isWhitespace)
            .allSatisfy { haystack.contains($0) }
    }
}
