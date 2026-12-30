import Foundation
import UIKit
import UniformTypeIdentifiers

private struct SharePayloadRecord: Codable, Sendable {
  let shareType: String
  let value: String
  let mimeType: String
  let originalName: String
  let sizeBytes: Double
}

final class ShareViewController: UIViewController {
  private static let appGroupId = "group.com.t3tools.nitrotrial"
  private static let payloadsKey = "t3.incomingShare.payloads"
  private var started = false

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .clear
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    guard !started else { return }
    started = true
    Task { @MainActor in
      await self.processSharedItems()
    }
  }

  @MainActor
  private func processSharedItems() async {
    let inputItems = (extensionContext?.inputItems as? [NSExtensionItem]) ?? []
    let batchId = UUID().uuidString.lowercased()
    var payloads: [SharePayloadRecord] = []

    for item in inputItems {
      let providers = item.attachments ?? []
      if providers.isEmpty, let text = item.attributedContentText?.string.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
        payloads.append(
          SharePayloadRecord(
            shareType: "text",
            value: text,
            mimeType: "text/plain",
            originalName: "",
            sizeBytes: -1
          )
        )
        continue
      }
      for provider in providers {
        // Copies are named by index, so it counts across every item of the share.
        if let record = await Self.extractPayload(from: provider, batchId: batchId, index: payloads.count) {
          payloads.append(record)
        }
      }
    }

    // The app fills its free attachment slots in order, so empty files and files it cannot read go last.
    payloads = payloads.filter { $0.sizeBytes > 0 } + payloads.filter { $0.sizeBytes <= 0 }

    if !payloads.isEmpty,
      let defaults = UserDefaults(suiteName: Self.appGroupId),
      let encoded = try? JSONEncoder().encode(payloads),
      let json = String(data: encoded, encoding: .utf8)
    {
      defaults.set(json, forKey: Self.payloadsKey)
      defaults.synchronize()
      openHostApp()
    }

    extensionContext?.completeRequest(returningItems: nil)
  }

  @MainActor
  private func openHostApp() {
    let rawScheme = (Bundle.main.object(forInfoDictionaryKey: "APP_URL_SCHEME") as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let scheme = (rawScheme?.isEmpty == false) ? rawScheme! : "t3nitro"
    guard let url = URL(string: "\(scheme)://incoming-share") else { return }

    // Extension-safe host app launch via responder chain selector lookup (APPLICATION_EXTENSION_API_ONLY = YES).
    let openSelector = NSSelectorFromString("openURL:options:completionHandler:")
    let legacySelector = NSSelectorFromString("openURL:")
    var responder: UIResponder? = self
    while let current = responder {
      if current.responds(to: openSelector),
        let method = class_getMethodImplementation(type(of: current), openSelector)
      {
        typealias OpenFn = @convention(c) (AnyObject, Selector, NSURL, NSDictionary, AnyObject?) -> Void
        let fn = unsafeBitCast(method, to: OpenFn.self)
        fn(current, openSelector, url as NSURL, NSDictionary(), nil)
        return
      } else if current.responds(to: legacySelector) {
        _ = current.perform(legacySelector, with: url)
        return
      }
      responder = current.next
    }
    extensionContext?.open(url, completionHandler: nil)
  }

  private static func extractPayload(
    from provider: NSItemProvider,
    batchId: String,
    index: Int
  ) async -> SharePayloadRecord? {
    // 1. Images
    if provider.hasItemConformingToTypeIdentifier(UTType.image.identifier) {
      let typeId = firstConformingType(in: provider, to: .image) ?? UTType.image.identifier
      return await copyFilePayload(
        provider: provider,
        typeIdentifier: typeId,
        shareType: "image",
        batchId: batchId,
        index: index
      )
    }

    // 2. Movies / Videos
    if provider.hasItemConformingToTypeIdentifier(UTType.movie.identifier) {
      let typeId = firstConformingType(in: provider, to: .movie) ?? UTType.movie.identifier
      return await copyFilePayload(
        provider: provider,
        typeIdentifier: typeId,
        shareType: "video",
        batchId: batchId,
        index: index
      )
    }

    // 3. Audio
    if provider.hasItemConformingToTypeIdentifier(UTType.audio.identifier) {
      let typeId = firstConformingType(in: provider, to: .audio) ?? UTType.audio.identifier
      return await copyFilePayload(
        provider: provider,
        typeIdentifier: typeId,
        shareType: "audio",
        batchId: batchId,
        index: index
      )
    }

    // 4. File URLs (PDFs, documents, archives, etc.)
    if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
      // A file representation of public.file-url holds the serialized URL, not the file it names.
      guard let url = await loadURL(from: provider, typeIdentifier: UTType.fileURL.identifier) else {
        return unreadablePayload(name: provider.suggestedName, batchId: batchId, index: index)
      }
      return copyExistingFile(url: url, shareType: "file", batchId: batchId, index: index, suggestedName: provider.suggestedName)
    }

    // 5. Web URLs
    if provider.hasItemConformingToTypeIdentifier(UTType.url.identifier) {
      if let url = await loadURL(from: provider, typeIdentifier: UTType.url.identifier) {
        if url.isFileURL {
          return copyExistingFile(url: url, shareType: shareTypeFor(url: url), batchId: batchId, index: index, suggestedName: provider.suggestedName)
        }
        return SharePayloadRecord(
          shareType: "url",
          value: url.absoluteString,
          mimeType: "text/uri-list",
          originalName: "",
          sizeBytes: -1
        )
      }
    }

    // 6. Plain text
    if provider.hasItemConformingToTypeIdentifier(UTType.plainText.identifier) {
      if let text = await loadText(from: provider) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty {
          return SharePayloadRecord(
            shareType: "text",
            value: trimmed,
            mimeType: "text/plain",
            originalName: "",
            sizeBytes: -1
          )
        }
      }
    }

    // 7. Generic data/item fallback
    if let fallbackType = provider.registeredTypeIdentifiers.first {
      return await copyFilePayload(
        provider: provider,
        typeIdentifier: fallbackType,
        shareType: "file",
        batchId: batchId,
        index: index
      )
    }

    return nil
  }

  private static func firstConformingType(in provider: NSItemProvider, to target: UTType) -> String? {
    provider.registeredTypeIdentifiers.first { id in
      guard let ut = UTType(id) else { return false }
      return ut.conforms(to: target)
    }
  }

  private static func shareTypeFor(url: URL) -> String {
    guard let ut = UTType(filenameExtension: url.pathExtension) else { return "file" }
    if ut.conforms(to: .image) { return "image" }
    if ut.conforms(to: .movie) { return "video" }
    if ut.conforms(to: .audio) { return "audio" }
    return "file"
  }

  private static func loadURL(from provider: NSItemProvider, typeIdentifier: String) async -> URL? {
    nonisolated(unsafe) let itemProvider = provider
    return await withCheckedContinuation { continuation in
      itemProvider.loadItem(forTypeIdentifier: typeIdentifier, options: nil) { item, _ in
        if let url = item as? URL {
          continuation.resume(returning: url)
        } else if let str = item as? String, let url = URL(string: str) {
          continuation.resume(returning: url)
        } else if let data = item as? Data, let str = String(data: data, encoding: .utf8), let url = URL(string: str) {
          continuation.resume(returning: url)
        } else {
          continuation.resume(returning: nil)
        }
      }
    }
  }

  private static func loadText(from provider: NSItemProvider) async -> String? {
    nonisolated(unsafe) let itemProvider = provider
    return await withCheckedContinuation { continuation in
      itemProvider.loadItem(forTypeIdentifier: UTType.plainText.identifier, options: nil) { item, _ in
        if let str = item as? String {
          continuation.resume(returning: str)
        } else if let data = item as? Data, let str = String(data: data, encoding: .utf8) {
          continuation.resume(returning: str)
        } else if let url = item as? URL, url.isFileURL, let str = try? String(contentsOf: url, encoding: .utf8) {
          continuation.resume(returning: str)
        } else {
          continuation.resume(returning: nil)
        }
      }
    }
  }

  private static func copyFilePayload(
    provider: NSItemProvider,
    typeIdentifier: String,
    shareType: String,
    batchId: String,
    index: Int
  ) async -> SharePayloadRecord? {
    let suggestedName = provider.suggestedName
    nonisolated(unsafe) let itemProvider = provider
    return await withCheckedContinuation { continuation in
      itemProvider.loadFileRepresentation(forTypeIdentifier: typeIdentifier) { url, _ in
        if let url {
          let record = Self.copyExistingFile(
            url: url,
            shareType: shareType,
            batchId: batchId,
            index: index,
            suggestedName: suggestedName
          )
          continuation.resume(returning: record)
          return
        }
        // Fallback for in-memory UIImage or Data shares
        itemProvider.loadItem(forTypeIdentifier: typeIdentifier, options: nil) { item, _ in
          if let image = item as? UIImage, let png = image.pngData() {
            let record = Self.writeData(
              data: png,
              shareType: "image",
              mimeType: "image/png",
              fileName: suggestedName.map { $0.hasSuffix(".png") ? $0 : "\($0).png" } ?? "shared-image-\(index + 1).png",
              batchId: batchId,
              index: index
            )
            continuation.resume(returning: record)
          } else if let data = item as? Data {
            let ut = UTType(typeIdentifier)
            let ext = ut?.preferredFilenameExtension ?? (shareType == "image" ? "png" : "bin")
            let mime = ut?.preferredMIMEType ?? (shareType == "image" ? "image/png" : "application/octet-stream")
            let name = suggestedName.map { $0.hasSuffix(".\(ext)") ? $0 : "\($0).\(ext)" } ?? "shared-\(shareType)-\(index + 1).\(ext)"
            let record = Self.writeData(
              data: data,
              shareType: shareType,
              mimeType: mime,
              fileName: name,
              batchId: batchId,
              index: index
            )
            continuation.resume(returning: record)
          } else if let fileURL = item as? URL, fileURL.isFileURL {
            let record = Self.copyExistingFile(
              url: fileURL,
              shareType: shareType,
              batchId: batchId,
              index: index,
              suggestedName: suggestedName
            )
            continuation.resume(returning: record)
          } else {
            continuation.resume(returning: nil)
          }
        }
      }
    }
  }

  private static func shareBatchDirectory(batchId: String) -> URL? {
    guard let container = FileManager.default.containerURL(
      forSecurityApplicationGroupIdentifier: appGroupId
    ) else { return nil }
    let root = container.appendingPathComponent("incoming-share", isDirectory: true)
    pruneStaleBatches(in: root)
    let dir = root.appendingPathComponent(batchId, isDirectory: true)
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
  }

  private static func pruneStaleBatches(in root: URL) {
    let cutoff = Date().addingTimeInterval(-24 * 60 * 60)
    guard
      let entries = try? FileManager.default.contentsOfDirectory(
        at: root,
        includingPropertiesForKeys: [.contentModificationDateKey],
        options: .skipsHiddenFiles
      )
    else { return }
    for entry in entries {
      let modified = (try? entry.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantFuture
      if modified < cutoff {
        try? FileManager.default.removeItem(at: entry)
      }
    }
  }

  private static func sanitizedFileName(_ raw: String, fallback: String) -> String {
    let base = (raw as NSString).lastPathComponent
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: ":", with: "_")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    return base.isEmpty ? fallback : base
  }

  private static func copyExistingFile(
    url: URL,
    shareType: String,
    batchId: String,
    index: Int,
    suggestedName: String?
  ) -> SharePayloadRecord? {
    guard let dir = shareBatchDirectory(batchId: batchId) else { return nil }
    let accessed = url.startAccessingSecurityScopedResource()
    defer { if accessed { url.stopAccessingSecurityScopedResource() } }

    let rawUrlName = url.lastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines)
    let originalName = sanitizedFileName(
      rawUrlName.isEmpty ? (suggestedName ?? "") : rawUrlName,
      fallback: "shared-\(shareType)-\(index + 1)"
    )
    let isDirectory = (try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? url.hasDirectoryPath
    guard !isDirectory else { return unreadablePayload(name: originalName, batchId: batchId, index: index) }
    let dest = dir.appendingPathComponent("\(index)-\(originalName)")
    try? FileManager.default.removeItem(at: dest)
    do {
      try FileManager.default.copyItem(at: url, to: dest)
    } catch {
      return unreadablePayload(name: originalName, batchId: batchId, index: index)
    }
    let ut = UTType(filenameExtension: dest.pathExtension)
    let mimeType = ut?.preferredMIMEType ?? (shareType == "image" ? "image/png" : "application/octet-stream")
    let size = (try? FileManager.default.attributesOfItem(atPath: dest.path)[.size] as? NSNumber)?.doubleValue ?? -1
    let resolvedType = shareType == "file" ? shareTypeFor(url: dest) : shareType
    return SharePayloadRecord(
      shareType: resolvedType,
      value: dest.absoluteString,
      mimeType: mimeType,
      originalName: originalName,
      sizeBytes: size
    )
  }

  /// Names a file that was never written, so the app's import reports it as unreadable.
  private static func unreadablePayload(name: String?, batchId: String, index: Int) -> SharePayloadRecord? {
    let name = sanitizedFileName(name ?? "", fallback: "shared-file-\(index + 1)")
    guard let missing = shareBatchDirectory(batchId: batchId)?.appendingPathComponent("missing/\(name)") else { return nil }
    return SharePayloadRecord(
      shareType: "file",
      value: missing.absoluteString,
      mimeType: "application/octet-stream",
      originalName: name,
      sizeBytes: -1
    )
  }

  private static func writeData(
    data: Data,
    shareType: String,
    mimeType: String,
    fileName: String,
    batchId: String,
    index: Int
  ) -> SharePayloadRecord? {
    guard let dir = shareBatchDirectory(batchId: batchId) else { return nil }
    let cleanName = sanitizedFileName(fileName, fallback: "shared-\(shareType)-\(index + 1)")
    let dest = dir.appendingPathComponent("\(index)-\(cleanName)")
    do {
      try data.write(to: dest, options: .atomic)
    } catch {
      return unreadablePayload(name: cleanName, batchId: batchId, index: index)
    }
    return SharePayloadRecord(
      shareType: shareType,
      value: dest.absoluteString,
      mimeType: mimeType,
      originalName: cleanName,
      sizeBytes: Double(data.count)
    )
  }
}
