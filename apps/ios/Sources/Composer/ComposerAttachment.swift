import Foundation
import ImageIO
import PhotosUI
import UniformTypeIdentifiers

struct ComposerProblem: LocalizedError {
    let errorDescription: String?
    init(_ message: String.LocalizationValue) { errorDescription = String(localized: message) }
}

struct ComposerAttachment: Identifiable, Codable, Equatable, Sendable {
    let id: UUID
    let name: String
    let mimeType: String
    let sizeBytes: Int
    var pastedText: Bool?
    var asFile: Bool?
    // Mobile can keep image records when it replaces the entire input with the attachment-only prompt.
    var imageRecord: JSON?

    private static let directory = URL.applicationSupportDirectory.appending(path: "DraftAttachments", directoryHint: .isDirectory)
    static let maxFileBytes = 50 * 1024 * 1024
    private static let imageTypes: Set<String> = ["image/jpeg", "image/png", "image/gif", "image/webp"]
    var isImage: Bool { Self.imageTypes.contains(mimeType.lowercased()) }
    var fileURL: URL { Self.directory.appending(path: id.uuidString) }

    func remove() { try? FileManager.default.removeItem(at: fileURL) }

    static func paste(_ text: String, name: String) throws -> Self {
        let bytes = Data(text.utf8)
        let file = Self(id: UUID(), name: name, mimeType: "text/plain;charset=utf-8", sizeBytes: bytes.count, pastedText: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try bytes.write(to: file.fileURL, options: .atomic)
        return file
    }

    private static func thumbnail(_ source: CGImageSource, pixels: Int) -> CGImage? {
        CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: pixels,
        ] as CFDictionary)
    }

    func preview() -> CGImage? {
        guard isImage, let source = CGImageSourceCreateWithURL(fileURL as CFURL, nil) else { return nil }
        return Self.thumbnail(source, pixels: 128)
    }

    // Picker URLs are valid only inside their callback. Keep a private copy for retries and draft restoration.
    static func copy(from url: URL, name suggested: String? = nil) throws -> Self {
        let fm = FileManager.default
        let id = UUID()
        let destination = directory.appending(path: id.uuidString)
        try fm.createDirectory(at: directory, withIntermediateDirectories: true)
        let values = try url.resourceValues(forKeys: [.fileSizeKey, .contentTypeKey])
        var name = suggested?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if name.isEmpty { name = url.lastPathComponent }
        guard let bytes = values.fileSize, bytes > 0 else { throw ComposerProblem("\(name) is empty.") }
        let source = CGImageSourceCreateWithURL(url as CFURL, nil)
        let type = source.flatMap(CGImageSourceGetType).flatMap { UTType($0 as String) } ?? values.contentType
        var mime = type?.preferredMIMEType ?? "application/octet-stream"
        if URL(filePath: name).pathExtension.isEmpty, let ext = type?.preferredFilenameExtension { name += ".\(ext)" }
        do {
            if let source, type?.conforms(to: .image) == true, !imageTypes.contains(mime) || bytes > 10 * 1024 * 1024 {
                guard let image = thumbnail(source, pixels: 3072),
                      let writer = CGImageDestinationCreateWithURL(destination as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else {
                    throw ComposerProblem("Could not read \(name).")
                }
                CGImageDestinationAddImage(writer, image, [kCGImageDestinationLossyCompressionQuality: 0.90] as CFDictionary)
                guard CGImageDestinationFinalize(writer) else { throw ComposerProblem("Could not convert \(name).") }
                name = (name as NSString).deletingPathExtension + ".jpg"
                mime = "image/jpeg"
            } else {
                guard bytes <= maxFileBytes else { throw ComposerProblem("\(name) exceeds the 50 MB file limit.") }
                if type?.conforms(to: .image) != true, try LocalAsset.isTypeScript(name, at: url) { mime = "text/plain" }
                try fm.copyItem(at: url, to: destination)
            }
            let size = try destination.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0
            if imageTypes.contains(mime), size > 10 * 1024 * 1024 { throw ComposerProblem("\(name) exceeds the 10 MB image limit.") }
            return Self(id: id, name: String(name.prefix(255)), mimeType: mime, sizeBytes: size)
        } catch {
            try? fm.removeItem(at: destination)
            throw error
        }
    }

    static let invalidReference = ComposerProblem("This message contains references that can’t be restored here. Your draft is unchanged.")

    // A signed attachment already has its final type and bytes. Picker conversion can change both.
    static func restored(_ file: JSON) throws -> Self {
        let image = file["type"] == "image"
        guard image || file["type"] == "file",
              let name = file["name"].string, (1...255).contains(name.utf16.count),
              let mime = file["mimeType"].string, (1...100).contains(mime.utf16.count),
              !mime.contains(where: \.isNewline),
              let size = file["sizeBytes"].int, (1...maxFileBytes).contains(size),
              !image || (imageTypes.contains(mime.lowercased()) && size <= 10 * 1024 * 1024),
              file["source"] == .null || (!image && file["source"]["_tag"] == "pasted-text")
        else { throw invalidReference }
        return Self(id: UUID(), name: name, mimeType: mime, sizeBytes: size,
                    pastedText: file["source"] == .null ? nil : true, asFile: image ? nil : true)
    }

    func copyBytes(from url: URL) throws {
        let fm = FileManager.default
        try fm.createDirectory(at: Self.directory, withIntermediateDirectories: true)
        try fm.copyItem(at: url, to: fileURL)
        guard try fileURL.resourceValues(forKeys: [.fileSizeKey]).fileSize == sizeBytes else {
            throw ComposerProblem("Could not read \(name).")
        }
    }

    var sendsAsImage: Bool { isImage && asFile != true }
    var usesImageReference: Bool { isImage || Self.supportsImageRecord(localFile) }

    private var fields: JSON {
        ["type": sendsAsImage ? "image" : "file", "name": .string(name), "mimeType": .string(mimeType),
         "sizeBytes": .number(Double(sizeBytes))]
    }

    var localFile: JSON {
        var file = fields
        file["id"] = .string(id.uuidString)
        return file
    }

    // A second pick can have a new private URL, and different pastes can have the same name and size.
    @concurrent static func unique(_ incoming: [Self], alongside existing: [Self]) async -> [Self] {
        var seen = existing
        return incoming.filter { file in
            guard !seen.contains(where: {
                $0.id == file.id || ($0.sizeBytes == file.sizeBytes && $0.name == file.name && $0.mimeType == file.mimeType &&
                    FileManager.default.contentsEqual(atPath: $0.fileURL.path, andPath: file.fileURL.path))
            }) else { return false }
            seen.append(file)
            return true
        }
    }

    // Like imageMimeType in packages/shared, mobile treats some document-picker files as images.
    private static func supportsImageRecord(_ file: JSON) -> Bool {
        let mime = (file["mimeType"].string ?? "").components(separatedBy: ";")[0]
            .trimmingCharacters(in: .whitespaces).lowercased()
        if imageTypes.contains(mime) { return true }
        let generic = ["", "application/octet-stream", "binary/octet-stream", "application/unknown", "video/mp2t", "video/vnd.dlna.mpeg-tts"]
        let ext = ((file["name"].string ?? "") as NSString).pathExtension.lowercased()
        return generic.contains(mime) && ["gif", "jpeg", "jpg", "png", "webp"].contains(ext)
    }

    // contextId belongs to the text. Only attachmentId changes at claim, local copy and upload.
    static func rebind(_ records: [JSON], from ids: [String], to files: [JSON]) throws -> [JSON] {
        let targets = files.compactMap { $0["id"].string }
        guard ids.count == files.count, Set(ids).count == ids.count, Set(targets).count == files.count,
              (ids + targets).allSatisfy({ $0.wholeMatch(of: #/[a-zA-Z0-9_-]{1,128}/#) != nil })
        else { throw invalidReference }
        let byID = Dictionary(uniqueKeysWithValues: zip(ids, files))
        return try records.map { record in
            guard record["kind"] == "image" || record["kind"] == "file" else {
                guard record["attachmentId"] == .null else { throw invalidReference }
                return record
            }
            guard let id = record["attachmentId"].string, let file = byID[id],
                  let name = file["name"].string, record["name"].string?.utf8.elementsEqual(name.utf8) == true,
                  let mime = file["mimeType"].string, record["mimeType"].string?.lowercased() == mime.lowercased(),
                  let size = file["sizeBytes"].int, record["sizeBytes"].int == size,
                  record["source"] == .null,
                  record["kind"] == file["type"] || (record["kind"] == "image" && file["type"] == "file" && supportsImageRecord(file))
            else { throw invalidReference }
            var result = record
            result["attachmentId"] = file["id"]
            return result
        }
    }

    static func validate(_ files: [Self], existing: [JSON] = []) throws {
        guard files.count + existing.count <= 100 else { throw ComposerProblem("Attach up to 100 files per message.") }
        let imageBytes = existing.filter {
            $0["type"] == "image" || imageTypes.contains($0["mimeType"].string?.lowercased() ?? "")
        }.reduce(0) { $0 + ($1["sizeBytes"].int ?? 0) }
        guard files.filter(\.isImage).reduce(imageBytes, { $0 + $1.sizeBytes }) <= 80 * 1024 * 1024 else {
            throw ComposerProblem("Images must total 80 MB or less.")
        }
    }

    static func upload(_ files: [Self], rpc: RPCClient) async throws -> [JSON] {
        try validate(files)
        var results: [JSON] = []
        var pending: [JSON] = []
        do {
            for file in files {
                try Task.checkCancellation()
                var fields = file.fields
                let slot = try await rpc.callWithOrigin("attachments.createUploadUrl", fields)
                guard let id = slot.value["attachmentId"].string else {
                    throw ComposerProblem("The server could not prepare the upload.")
                }
                pending.append(["attachmentId": .string(id)])
                let url = try slot.signedURL(under: "/api/attachments/upload/")
                var request = URLRequest(url: url)
                request.httpMethod = "POST"
                request.setValue(file.mimeType, forHTTPHeaderField: "Content-Type")
                let (_, response) = try await URLSession.signedAssets.upload(for: request, fromFile: file.fileURL)
                guard let status = (response as? HTTPURLResponse)?.statusCode, (200..<300).contains(status) else {
                    throw ComposerProblem("Could not upload \(file.name).")
                }
                fields["id"] = .string(id)
                if file.pastedText == true { fields["source"] = ["_tag": "pasted-text"] }
                results.append(fields)
            }
            return results
        } catch {
            for payload in pending { _ = try? await rpc.call("attachments.delete", payload) }
            throw error
        }
    }
}

@MainActor final class AttachmentPicker: NSObject, PHPickerViewControllerDelegate, UIDocumentPickerDelegate {
    typealias Batch = @MainActor ([Result<ComposerAttachment, Error>]) async -> Void
    var onPick: ((Result<ComposerAttachment, Error>) -> Void)?
    var onBusy: ((Bool) -> Void)?
    private var selection: Batch?
    var isBusy: Bool { imports > 0 }
    private var imports = 0 {
        didSet { if (oldValue == 0) != (imports == 0) { onBusy?(imports > 0) } }
    }

    func photos(from host: UIViewController, receive: Batch? = nil) {
        selection = receive
        var config = PHPickerConfiguration()
        config.filter = .images
        config.selectionLimit = 100
        config.selection = .ordered
        let picker = PHPickerViewController(configuration: config)
        picker.delegate = self
        host.present(picker, animated: true)
    }

    func files(from host: UIViewController, receive: Batch? = nil) {
        selection = receive
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: true)
        picker.allowsMultipleSelection = true
        picker.delegate = self
        host.present(picker, animated: true)
    }

    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        picker.dismiss(animated: true)
        importImages(results.map(\.itemProvider), receive: selection)
        selection = nil
    }

    func importImages(_ providers: [NSItemProvider], receive: Batch?) {
        load(providers, receive: receive) { provider in
            let name = provider.suggestedName
            return await withCheckedContinuation { continuation in
                provider.loadFileRepresentation(forTypeIdentifier: UTType.image.identifier) { @Sendable url, error in
                    continuation.resume(returning: Result {
                        guard let url else { throw error ?? ComposerProblem("Could not load the image.") }
                        return try ComposerAttachment.copy(from: url, name: name)
                    })
                }
            }
        }
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) { selection = nil }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        load(urls, receive: selection) { url in
            await Task.detached(priority: .userInitiated) {
                Result { try ComposerAttachment.copy(from: url) }
            }.value
        }
        selection = nil
    }

    private func load<Item>(_ items: [Item], receive: Batch?,
                            read: @escaping @MainActor (Item) async -> Result<ComposerAttachment, Error>) {
        guard !items.isEmpty else { return }
        imports += 1
        Task { [onPick] in
            defer { imports -= 1 }
            var batch: [Result<ComposerAttachment, Error>] = []
            for item in items {
                let result = await read(item)
                if receive != nil { batch.append(result) }
                else if let onPick { onPick(result) } else { try? result.get().remove() }
            }
            await receive?(batch)
        }
    }
}
