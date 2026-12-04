import Foundation
import ImageIO
import Synchronization
import UniformTypeIdentifiers

struct SharedInbox: Sendable {
    struct Entry: Identifiable, Sendable {
        let id: UUID
        let text: String
        let files: [File]
    }

    struct File: Sendable {
        let url: URL
        let name: String
        let sizeBytes: Int
    }

    static func thumbnail(_ url: URL, pixels: Int) -> CGImage? {
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
        return CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: pixels,
        ] as CFDictionary)
    }

    struct Problem: LocalizedError {
        let errorDescription: String?
        init(_ message: String.LocalizationValue) { errorDescription = String(localized: message) }
        static var unavailable: Self { Self("Could not save the shared items. Try again or share fewer items.") }
        static var empty: Self { Self("There is nothing to share.") }
        static var tooLong: Self { Self("Messages can contain up to 120,000 characters.") }
    }

    private struct StoredFile: Codable {
        let id: UUID
        let name: String
        let sizeBytes: Int

        // Only the extension is needed on disk for the composer's content type lookup.
        func url(in directory: URL) -> URL {
            let ext = (name as NSString).pathExtension
            let url = directory.appending(path: id.uuidString)
            return ext.isEmpty || ext.utf8.count > 32 ? url : url.appendingPathExtension(ext)
        }
    }

    private struct Manifest: Codable {
        var text = ""
        var files: [StoredFile] = []
    }

    private static let maxText = 120_000
    // Each UTF-16 code unit needs at most three UTF-8 bytes, plus an optional BOM.
    private static let maxTextBytes = maxText * 3 + 3
    private static let maxFiles = 100
    private static let maxBytes = 50 * 1024 * 1024
    private static let pendingPrefix = ".pending-"
    private let directory: URL

    init(directory: URL? = nil) throws {
        var root: URL
        if let directory {
            root = directory
        } else {
            guard let group = Bundle.main.object(forInfoDictionaryKey: "T3ShareGroup") as? String,
                  !group.isEmpty,
                  let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
            else { throw Problem.unavailable }
            root = container.appending(path: "ShareInbox", directoryHint: .isDirectory)
        }
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try root.setResourceValues(values)
        self.directory = root
    }

    // Saving writes the manifest last, then renames the whole directory. Even a damaged
    // entry stays individually addressable so the app can discard it and read the next.
    func ids() throws -> [UUID] {
        let urls = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: [.contentModificationDateKey])
        var entries: [(UUID, Date)] = []
        let stale = Date().addingTimeInterval(-86_400)
        for url in urls {
            let name = url.lastPathComponent
            guard let date = try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate else { continue }
            if let id = UUID(uuidString: name) {
                entries.append((id, date))
            } else if date < stale, name.hasPrefix(Self.pendingPrefix),
                      UUID(uuidString: String(name.dropFirst(Self.pendingPrefix.count))) != nil {
                // iOS can terminate a share extension without calling its cancellation handler.
                try? FileManager.default.removeItem(at: url)
            }
        }
        return entries.sorted { ($0.1, $0.0.uuidString) < ($1.1, $1.0.uuidString) }.map(\.0)
    }

    func entry(_ id: UUID) throws -> Entry {
        let folder = directory.appending(path: id.uuidString, directoryHint: .isDirectory)
        let values = try folder.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey])
        guard values.isDirectory == true, values.isSymbolicLink != true else { throw Problem.unavailable }
        let url = folder.appending(path: "share.json")
        guard try Self.size(of: url) <= 1024 * 1024 else { throw Problem.unavailable }
        let manifest = try JSONDecoder().decode(Manifest.self, from: Data(contentsOf: url))
        guard manifest.text.utf16.count <= Self.maxText, manifest.files.count <= Self.maxFiles,
              !manifest.text.isEmpty || !manifest.files.isEmpty else { throw Problem.unavailable }
        let files = try manifest.files.map { file in
            let source = file.url(in: folder)
            guard file.sizeBytes > 0, file.sizeBytes <= Self.maxBytes, try Self.size(of: source) == file.sizeBytes else {
                throw Problem.unavailable
            }
            return File(url: source, name: file.name, sizeBytes: file.sizeBytes)
        }
        return Entry(id: id, text: manifest.text, files: files)
    }

    func remove(_ id: UUID) throws {
        try FileManager.default.removeItem(at: directory.appending(path: id.uuidString))
    }

    func begin() throws -> Draft { try Draft(directory: directory) }

    private static func size(of url: URL) throws -> Int {
        // A provider can reuse a URL after replacing its contents. URLResourceValues caches the old size.
        let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
        guard attributes[.type] as? FileAttributeType == .typeRegular, let size = attributes[.size] as? NSNumber else {
            throw Problem.unavailable
        }
        return size.intValue
    }

    final class Draft: Sendable {
        private struct Contents {
            var active = true
            var manifest = Manifest()
            var seen: Set<String> = []
            var imageBytes = 0
        }

        private let id = UUID()
        private let staging: URL
        private let contents = Mutex(Contents())

        fileprivate init(directory: URL) throws {
            staging = directory.appending(path: pendingPrefix + id.uuidString, directoryHint: .isDirectory)
            try FileManager.default.createDirectory(at: staging, withIntermediateDirectories: false)
        }

        deinit { try? FileManager.default.removeItem(at: staging) }

        func cancel() {
            contents.withLock { $0.active = false }
            try? FileManager.default.removeItem(at: staging)
        }

        func firstThumbnail() -> CGImage? {
            let file = contents.withLock { $0.manifest.files.first }
            return file.flatMap { SharedInbox.thumbnail($0.url(in: staging), pixels: 768) }
        }

        var preview: String {
            contents.withLock { state in
                guard state.active else { return "" }
                let manifest = state.manifest
                let text = String(manifest.text.prefix(2000)) + (manifest.text.count > 2000 ? "…" : "")
                let files = manifest.files.map(\.name).joined(separator: "\n")
                return [text, files].filter { !$0.isEmpty }.joined(separator: "\n\n")
            }
        }

        func add(text: String) throws {
            guard text.utf16.count <= maxText else { throw Problem.tooLong }
            let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !value.isEmpty else { return }
            try contents.withLock { state in
                guard state.active else { throw CancellationError() }
                guard !state.seen.contains(value) else { return }
                let separator = state.manifest.text.isEmpty ? "" : "\n\n"
                guard state.manifest.text.utf16.count + separator.utf16.count + value.utf16.count <= maxText else {
                    throw Problem.tooLong
                }
                state.seen.insert(value)
                state.manifest.text += separator + value
            }
        }

        func addTextFile(_ url: URL, type: UTType) throws {
            guard url.isFileURL else { throw Problem.unavailable }
            let scoped = url.startAccessingSecurityScopedResource()
            defer { if scoped { url.stopAccessingSecurityScopedResource() } }
            let size = try SharedInbox.size(of: url)
            guard size <= maxTextBytes else { throw Problem.tooLong }
            let input = try FileHandle(forReadingFrom: url)
            defer { try? input.close() }
            guard let data = try input.read(upToCount: size + 1), data.count == size else { throw Problem.unavailable }
            try addText(data, type: type)
        }

        func addText(_ data: Data, type: UTType) throws {
            guard data.count <= maxTextBytes else { throw Problem.tooLong }
            let utf16 = type == .utf16PlainText || type == .utf16ExternalPlainText
            guard let value = String(data: data, encoding: utf16 ? .utf16 : .utf8) else { throw Problem.unavailable }
            try add(text: value)
        }

        func add(file source: URL, name suggested: String? = nil, type: UTType? = nil) throws {
            guard source.isFileURL else { throw Problem.unavailable }
            let scoped = source.startAccessingSecurityScopedResource()
            defer { if scoped { source.stopAccessingSecurityScopedResource() } }
            let name = Self.filename(suggested, source: source, type: type)
            let size = try SharedInbox.size(of: source)
            guard size > 0 else { throw Problem("\(name) is empty.") }
            guard size <= maxBytes else { throw Problem("\(name) exceeds the 50 MB file limit.") }
            let file = StoredFile(id: UUID(), name: name, sizeBytes: size)
            let target = file.url(in: staging)
            let imageType = CGImageSourceCreateWithURL(source as CFURL, nil).flatMap(CGImageSourceGetType)
                .flatMap { UTType($0 as String) }
            let isImage = [type, imageType, UTType(filenameExtension: target.pathExtension)].contains { $0?.conforms(to: .image) == true }
            if isImage, size > 10 * 1024 * 1024 { throw Problem("\(name) exceeds the 10 MB image limit.") }
            do {
                try copy(source, to: target, size: size)
                try contents.withLock { state in
                    guard state.active else { throw CancellationError() }
                    guard state.manifest.files.count < maxFiles else { throw Problem("Attach up to 100 files per message.") }
                    let total = state.imageBytes + (isImage ? size : 0)
                    guard total <= 80 * 1024 * 1024 else { throw Problem("Images must total 80 MB or less.") }
                    state.imageBytes = total
                    state.manifest.files.append(file)
                }
            } catch {
                try? FileManager.default.removeItem(at: target)
                throw error
            }
        }

        private static func filename(_ suggested: String?, source: URL, type: UTType?) -> String {
            var name = ((suggested ?? "") as NSString).lastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines)
            if name.isEmpty || name == "." || name == ".." { name = source.lastPathComponent }
            if (name as NSString).pathExtension.isEmpty {
                let ext = type?.preferredFilenameExtension ?? source.pathExtension
                if !ext.isEmpty { name += ".\(ext)" }
            }
            guard name.utf16.count > 255 else { return name }
            let ext = (name as NSString).pathExtension
            let suffix = ext.isEmpty || ext.utf16.count > 32 ? "" : "." + ext
            return String(decoding: name.utf16.prefix(255 - suffix.utf16.count), as: UTF16.self) + suffix
        }

        private func copy(_ source: URL, to target: URL, size: Int) throws {
            let input = try FileHandle(forReadingFrom: source)
            defer { try? input.close() }
            guard FileManager.default.createFile(atPath: target.path, contents: nil) else { throw Problem.unavailable }
            let output = try FileHandle(forWritingTo: target)
            defer { try? output.close() }
            var count = 0
            while count < size {
                guard contents.withLock({ $0.active }) else { throw CancellationError() }
                try autoreleasepool {
                    guard let bytes = try input.read(upToCount: min(256 * 1024, size - count)), !bytes.isEmpty else {
                        throw Problem.unavailable
                    }
                    try output.write(contentsOf: bytes)
                    count += bytes.count
                }
            }
            guard try input.read(upToCount: 1)?.isEmpty != false else { throw Problem.unavailable }
        }

        @discardableResult
        func commit() throws -> UUID {
            try contents.withLock { state in
                guard state.active else { throw CancellationError() }
                let manifest = state.manifest
                guard !manifest.text.isEmpty || !manifest.files.isEmpty else { throw Problem.empty }
                try JSONEncoder().encode(manifest).write(to: staging.appending(path: "share.json"), options: .atomic)
                try FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: staging.path)
                let final = staging.deletingLastPathComponent().appending(path: id.uuidString, directoryHint: .isDirectory)
                try FileManager.default.moveItem(at: staging, to: final)
                state.active = false
                return id
            }
        }
    }
}
