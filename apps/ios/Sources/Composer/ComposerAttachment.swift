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

    private static let directory = URL.applicationSupportDirectory.appending(path: "DraftAttachments", directoryHint: .isDirectory)
    static let maxFileBytes = 50 * 1024 * 1024
    private static let imageTypes: Set<String> = ["image/jpeg", "image/png", "image/gif", "image/webp"]
    var isImage: Bool { Self.imageTypes.contains(mimeType) }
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

    static func validate(_ files: [Self], existing: [JSON] = []) throws {
        guard files.count + existing.count <= 100 else { throw ComposerProblem("Attach up to 100 files per message.") }
        let imageBytes = existing.filter { $0["type"] == "image" }.reduce(0) { $0 + ($1["sizeBytes"].int ?? 0) }
        guard files.filter(\.isImage).reduce(imageBytes, { $0 + $1.sizeBytes }) <= 80 * 1024 * 1024 else {
            throw ComposerProblem("Images must total 80 MB or less.")
        }
    }

    static func upload(_ files: [Self], rpc: RPCClient, baseURL: URL) async throws -> [JSON] {
        try validate(files)
        var results: [JSON] = []
        var pending: [JSON] = []
        do {
            for file in files {
                try Task.checkCancellation()
                var fields: JSON = [
                    "type": file.isImage ? "image" : "file",
                    "name": .string(file.name), "mimeType": .string(file.mimeType),
                    "sizeBytes": .number(Double(file.sizeBytes)),
                ]
                let slot = try await rpc.call("attachments.createUploadUrl", fields)
                guard let id = slot["attachmentId"].string,
                      let path = slot["relativeUrl"].string, path.hasPrefix("/api/attachments/upload/"),
                      let url = URL(string: path, relativeTo: baseURL)?.absoluteURL else {
                    throw ComposerProblem("The server could not prepare the upload.")
                }
                pending.append(["attachmentId": .string(id)])
                var request = URLRequest(url: url)
                request.httpMethod = "POST"
                request.setValue(file.mimeType, forHTTPHeaderField: "Content-Type")
                let (_, response) = try await URLSession.shared.upload(for: request, fromFile: file.fileURL, delegate: RejectRedirects())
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
    var onPick: ((Result<ComposerAttachment, Error>) -> Void)?
    var onBusy: ((Bool) -> Void)?
    var isBusy: Bool { imports > 0 }
    private var imports = 0 {
        didSet { if (oldValue == 0) != (imports == 0) { onBusy?(imports > 0) } }
    }

    func photos(from host: UIViewController) {
        var config = PHPickerConfiguration()
        config.filter = .images
        config.selectionLimit = 100
        config.selection = .ordered
        let picker = PHPickerViewController(configuration: config)
        picker.delegate = self
        host.present(picker, animated: true)
    }

    func files(from host: UIViewController) {
        let picker = UIDocumentPickerViewController(forOpeningContentTypes: [.item], asCopy: true)
        picker.allowsMultipleSelection = true
        picker.delegate = self
        host.present(picker, animated: true)
    }

    func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
        picker.dismiss(animated: true)
        importImages(results.map(\.itemProvider))
    }

    func importImages(_ providers: [NSItemProvider]) {
        guard !providers.isEmpty else { return }
        imports += 1
        Task { [onPick] in
            defer { imports -= 1 }
            for provider in providers {
                let name = provider.suggestedName
                let result: Result<ComposerAttachment, Error> = await withCheckedContinuation { continuation in
                    provider.loadFileRepresentation(forTypeIdentifier: UTType.image.identifier) { @Sendable url, error in
                        continuation.resume(returning: Result {
                            guard let url else { throw error ?? ComposerProblem("Could not load the image.") }
                            return try ComposerAttachment.copy(from: url, name: name)
                        })
                    }
                }
                if let onPick { onPick(result) } else { try? result.get().remove() }
            }
        }
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        imports += 1
        Task { [onPick] in
            defer { imports -= 1 }
            for url in urls {
                let result = await Task.detached(priority: .userInitiated) {
                    Result { try ComposerAttachment.copy(from: url) }
                }.value
                if let onPick { onPick(result) } else { try? result.get().remove() }
            }
        }
    }
}
