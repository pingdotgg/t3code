import Foundation

extension ThreadSummary {
    var sidebarTags: [String] { raw["tags"].array?.compactMap(\.string) ?? [] }

    var isNestedThread: Bool {
        let lineage = raw["lineage"]
        return lineage["relationshipToParent"] == "subagent" ||
            lineage["sideChat"].bool == true || lineage["workflowStep"].bool == true
    }
}

struct SidebarTags: Sendable {
    let environmentID: String
    var hidden: Set<String>?
    var revealed = false

    static func hiddenTags(settings: JSON) -> Set<String> {
        guard settings["hideTaggedThreads"].bool == true else { return [] }
        return Set((settings["hiddenThreadTags"].array ?? []).compactMap {
            guard let tag = $0.string?.trimmingCharacters(in: .whitespacesAndNewlines), !tag.isEmpty else { return nil }
            return tag
        })
    }

    static func load(for id: String, defaults: UserDefaults = .standard) -> Self {
        Self(environmentID: id, hidden: defaults.stringArray(forKey: "sidebarTags/\(id)").map(Set.init))
    }

    func save(defaults: UserDefaults = .standard) {
        defaults.set(hidden.map(Array.init), forKey: "sidebarTags/\(environmentID)")
    }

    static func remove(for id: String, defaults: UserDefaults = .standard) {
        defaults.removeObject(forKey: "sidebarTags/\(id)")
        defaults.removeObject(forKey: "sidebar/\(id)")
    }

    var isFiltering: Bool { !revealed && hidden?.isEmpty == false }

    // Put live shell rows first. A search hit can carry older tags for the same thread.
    func hiddenIDs(in threads: [ThreadSummary], isCached: Bool) -> Set<String> {
        guard isFiltering, let hidden else { return [] }
        var index: [String: Int] = [:]
        for i in threads.indices where index[threads[i].id] == nil { index[threads[i].id] = i }
        var result: [String: Bool] = [:]
        var path: [String] = []
        for id in index.keys where result[id] == nil {
            var current = id
            var hide = true
            while let i = index[current] {
                if let known = result[current] { hide = known; break }
                let thread = threads[i]
                // Seed the lookup so a malformed parent cycle stops here.
                result[current] = false
                path.append(current)
                if isCached && thread.raw["tags"].array == nil { break }
                if thread.isNestedThread, let parent = thread.raw["lineage"]["parentThreadId"].string {
                    current = parent
                } else if let parent = thread.raw["delegatedFrom"]["threadId"].string {
                    guard thread.raw["delegatedFrom"]["environmentId"].string == environmentID else { break }
                    current = parent
                } else {
                    hide = thread.sidebarTags.contains(where: hidden.contains)
                    break
                }
            }
            for child in path { result[child] = hide }
            path.removeAll(keepingCapacity: true)
        }
        return Set(result.compactMap { $0.value ? $0.key : nil })
    }
}
