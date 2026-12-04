import Foundation

struct ProjectFolders {
    struct Item {
        let path: String
        let name: String
        let state: String?
        let discovered: Bool
        let tracked: Bool
        var selected: Bool
    }

    private(set) var items: [Item] = []
    var overLimit: Bool { items.lazy.filter { $0.selected && !$0.discovered }.count > 128 }

    init(tracked: [JSON], scanned: [JSON] = []) {
        var seen = Set<String>()
        for entry in tracked {
            guard let path = entry["path"].string, let name = entry["name"].string,
                  seen.insert(Self.key(path)).inserted else { continue }
            items.append(Item(path: path, name: name, state: entry["state"].string,
                              discovered: entry["discovered"].bool == true, tracked: true, selected: true))
        }
        for entry in scanned where entry["source"] == "code-workspace" {
            guard let path = entry["path"].string, let name = entry["name"].string,
                  seen.insert(Self.key(path)).inserted else { continue }
            items.append(Item(path: path, name: Self.shortName(name), state: nil,
                              discovered: false, tracked: false, selected: false))
        }
    }

    private static func key(_ path: String) -> String { HostFolder(path)?.comparablePath ?? path }

    private static func shortName(_ name: String) -> String {
        String(decoding: name.utf16.prefix(128), as: UTF16.self).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    mutating func toggle(_ index: Int) {
        guard !items[index].discovered else { return }
        items[index].selected.toggle()
    }

    mutating func include(path: String) -> Bool {
        guard let folder = HostFolder(path), !folder.path.hasPrefix("~/"),
              let leaf = folder.path.split(separator: "/").last, leaf != ".", leaf != ".." else { return false }
        if let index = items.firstIndex(where: { Self.key($0.path) == folder.comparablePath }) {
            items[index].selected = true
        } else {
            let name = Self.shortName(String(leaf))
            guard !name.isEmpty else { return false }
            items.append(Item(path: folder.path, name: name, state: nil,
                              discovered: false, tracked: false, selected: true))
        }
        return true
    }

    // Other clients can change this list while the sheet is open. Never replace the whole list.
    var changes: [String: JSON] {
        var add: [JSON] = []
        var remove: [JSON] = []
        for item in items where item.selected != item.tracked {
            if item.selected { add.append(["path": .string(item.path), "name": .string(item.name)]) }
            else { remove.append(.string(item.path)) }
        }
        var changes: [String: JSON] = [:]
        if !add.isEmpty { changes["trackFolders"] = .array(add) }
        if !remove.isEmpty { changes["untrackFolders"] = .array(remove) }
        return changes
    }
}
