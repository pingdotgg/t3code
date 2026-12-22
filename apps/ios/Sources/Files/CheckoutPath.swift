import Foundation

// These are host paths. The phone's filesystem rules and Unicode equivalence
// cannot tell us whether two names refer to the same file on the host.
struct CheckoutPath {
    private let volume: String
    private var parts: [String] = []

    init?(_ cwd: String, path: String? = nil) {
        let share = cwd.hasPrefix("\\\\") || cwd.hasPrefix("//")
        let drive = cwd.first?.isASCII == true && cwd.first?.isLetter == true &&
            (cwd.dropFirst().hasPrefix(":/") || cwd.dropFirst().hasPrefix(":\\"))
        let windows = share || drive
        func components(_ value: String) -> [String] {
            let name = windows ? value.replacingOccurrences(of: "\\", with: "/") : value
            return name.unicodeScalars.split(separator: "/").map(String.init)
        }
        var folders = components(cwd)
        if share {
            guard folders.count >= 2, folders.prefix(2).allSatisfy({ $0 != "." && $0 != ".." && $0 != "?" }) else { return nil }
            volume = "//" + folders.prefix(2).joined(separator: "/")
            folders.removeFirst(2)
        } else if drive {
            volume = folders.removeFirst() + "/"
        } else {
            guard cwd.unicodeScalars.first == "/", !cwd.unicodeScalars.contains("\\") else { return nil }
            volume = "/"
        }
        func append(_ names: [String], to parts: inout [String]) -> Bool {
            let floor = parts.count
            for name in names where name != "." {
                if name == ".." {
                    guard parts.count > floor else { return false }
                    parts.removeLast()
                } else {
                    guard !name.utf8.contains(0), !windows || !name.contains(":") else { return false }
                    parts.append(name)
                }
            }
            return true
        }
        guard append(folders, to: &parts) else { return nil }
        if let path {
            let count = parts.count
            guard !WorkspaceFiles.isAbsolute(path), path.unicodeScalars.first != "\\",
                  windows || !path.unicodeScalars.contains("\\"),
                  append(components(path), to: &parts), parts.count > count else { return nil }
        }
    }

    private func prefix(_ count: Int) -> String {
        if count == 0 { return volume }
        return volume + (volume.hasSuffix("/") ? "" : "/") + parts.prefix(count).joined(separator: "/")
    }

    private var name: String { prefix(parts.count) }

    static func root(_ cwd: String) -> String? { CheckoutPath(cwd)?.name }

    static func folderName(_ path: String) -> String {
        path.split(whereSeparator: { $0 == "/" || $0 == "\\" }).last.map(String.init) ?? path
    }

    // UIKit truncates menu subtitles at the end. Keep the checkout folder visible.
    static func menuPath(_ path: String) -> String {
        path.count > 36 ? "…/" + folderName(path) : path
    }

    static func clipboardPaths(_ path: String, in cwd: String) -> (full: String, relative: String?)? {
        let file = WorkspaceFiles.isAbsolute(path) ? CheckoutPath(path) : CheckoutPath(cwd, path: path)
        guard let file, !file.parts.isEmpty else { return nil }
        let windows = file.volume != "/"
        func native(_ name: String) -> String {
            windows ? name.replacingOccurrences(of: "/", with: "\\") : name
        }
        let full = native(file.name)
        guard let base = CheckoutPath(cwd), file.parts.count > base.parts.count else { return (full, nil) }
        let parent = file.prefix(base.parts.count)
        guard windows ? parent.caseInsensitiveCompare(base.name) == .orderedSame : parent.utf8.elementsEqual(base.name.utf8)
        else { return (full, nil) }
        return (full, native(file.parts.dropFirst(base.parts.count).joined(separator: "/")))
    }

    static func relative(_ path: String, from root: String, in checkout: String) -> String? {
        guard let file = CheckoutPath(root, path: path), let base = CheckoutPath(checkout),
              file.parts.count > base.parts.count,
              file.prefix(base.parts.count).utf8.elementsEqual(base.name.utf8) else { return nil }
        let result = file.parts.dropFirst(base.parts.count).joined(separator: "/")
        return WorkspaceFiles.isAbsolute(result) ? nil : result
    }
}
