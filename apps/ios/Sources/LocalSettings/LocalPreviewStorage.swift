import Foundation

struct LocalPreviewStorage {
    let environments: [(environment: SavedEnvironment, bytes: Int64)]
    let otherBytes: Int64
    let totalBytes: Int64

    init(bytes: [String: Int64], saved: [SavedEnvironment]) {
        var remaining = bytes
        environments = saved.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
            .compactMap { environment in
                let directory = WorkspaceCache.Owner(environment.id).directory
                guard let size = remaining.removeValue(forKey: directory), size > 0 else { return nil }
                return (environment, size)
            }
        otherBytes = remaining.values.reduce(0, +)
        totalBytes = bytes.values.reduce(0, +)
    }

    // The cache has one folder per environment. Count file lengths without opening any previews.
    static func bytes(in root: URL) throws -> [String: Int64] {
        let keys: Set<URLResourceKey> = [.fileResourceTypeKey, .fileSizeKey]
        func children(_ folder: URL) throws -> [URL] {
            do {
                return try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: Array(keys))
            } catch CocoaError.fileReadNoSuchFile { return [] }
            catch CocoaError.fileNoSuchFile { return [] }
        }

        var sizes: [String: Int64] = [:]
        for folder in try children(root) {
            guard try folder.resourceValues(forKeys: keys).fileResourceType == .directory else { continue }
            for file in try children(folder) {
                let info = try file.resourceValues(forKeys: keys)
                guard info.fileResourceType == .regular, let size = info.fileSize else { continue }
                sizes[folder.lastPathComponent, default: 0] += Int64(size)
            }
        }
        return sizes
    }
}
