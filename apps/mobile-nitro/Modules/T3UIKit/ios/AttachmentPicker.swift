internal import AVFoundation
internal import Foundation
internal import ImageIO
internal import NitroModules
internal import PhotosUI
internal import UIKit
internal import UniformTypeIdentifiers

extension HybridT3UIKit {
  func pickMedia(options: AttachmentPickerOptions) throws -> any Promise<AttachmentPickResult> {
    return .async {
      let picked = await AttachmentPicker.presentPhotos(options)
      return await AttachmentPicker.copy(picked, options: options, fromDocuments: false)
    }
  }

  func takePhoto(options: AttachmentPickerOptions) throws -> any Promise<AttachmentPickResult> {
    return .async {
      guard let capture = try await AttachmentPicker.presentCamera(options) else {
        return AttachmentPickResult(attachments: [], failedNames: [])
      }
      let pick: PendingPick
      switch capture {
      case .photo(let data):
        pick = PendingPick(name: "photo.jpg") { destination in try data.write(to: destination) }
      case .movie(let url):
        pick = PendingPick(name: "video.mov") { destination in
          try FileManager.default.moveItem(at: url, to: destination)
        }
      }
      defer {
        if case .movie(let url) = capture { try? FileManager.default.removeItem(at: url) }
      }
      return await AttachmentPicker.copy([pick], options: options, fromDocuments: false)
    }
  }

  func pickDocuments(options: AttachmentPickerOptions) throws -> any Promise<AttachmentPickResult> {
    return .async {
      let picked = await AttachmentPicker.presentDocuments(options)
      return await AttachmentPicker.copy(picked, options: options, fromDocuments: true)
    }
  }

  func importAttachmentFiles(fileURLs: [String], options: AttachmentPickerOptions) throws
    -> any Promise<AttachmentPickResult>
  {
    let picks = fileURLs.compactMap(URL.init(string:)).filter(\.isFileURL).map { url in
      // A pasted document was staged for this import alone, so it moves; it also stays a file
      // when it is a picture the composer could not load as an image.
      let isPastedDocument = ComposerPasteStaging.isDocument(url)
      return PendingPick(name: url.lastPathComponent, isDocument: isPastedDocument) { destination in
        guard isPastedDocument else {
          return try FileManager.default.copyItem(at: url, to: destination)
        }
        defer { try? FileManager.default.removeItem(at: url) }
        try FileManager.default.moveItem(at: url, to: destination)
      }
    }
    return .async {
      await AttachmentPicker.copy(picks, options: options, fromDocuments: false)
    }
  }
}

/// A pick still in the picker's hands: copies it to `destination` while its file is readable.
private struct PendingPick: Sendable {
  let name: String
  var isDocument = false
  let copy: @Sendable (_ destination: URL) async throws -> Void
}

/// A document left where it was; JS rejects the pick by this size.
private struct OversizedFile: Error {
  let size: Int
}

private enum AttachmentPicker {
  /// Keeps the presented picker's delegate alive until it reports.
  @MainActor static var delegate: AnyObject?

  static let thumbnailEdge: Double = 216
  static let jpegQuality: CGFloat = 0.85

  @MainActor
  static func presentPhotos(_ options: AttachmentPickerOptions) async -> [PendingPick] {
    guard let presenter = presenterViewController() else { return [] }
    var configuration = PHPickerConfiguration()
    configuration.selectionLimit = max(1, Int(options.selectionLimit))
    configuration.filter = options.includeVideos ? .any(of: [.images, .videos]) : .images
    configuration.preferredAssetRepresentationMode = .current
    configuration.selection = .ordered
    return await withCheckedContinuation { continuation in
      let picker = PHPickerViewController(configuration: configuration)
      let handler = PhotoPickerDelegate { results in
        delegate = nil
        continuation.resume(returning: results.map(photoPick))
      }
      delegate = handler
      picker.delegate = handler
      presenter.present(picker, animated: true)
    }
  }

  @MainActor
  static func presentCamera(_ options: AttachmentPickerOptions) async throws -> ComposerCamera.Capture? {
    guard let presenter = presenterViewController(), !(presenter is ComposerCamera) else { return nil }
    guard await AVCaptureDevice.requestAccess(for: .video) else {
      throw RuntimeError("Camera access was denied.")
    }
    guard presenter === presenterViewController(), let window = presenter.viewIfLoaded?.window,
      !presenter.isBeingDismissed
    else { return nil }
    window.endEditing(true)
    return try await withCheckedThrowingContinuation { continuation in
      let camera = ComposerCamera(options: options, completion: continuation)
      presenter.present(camera, animated: false)
    }
  }

  @MainActor
  static func presentDocuments(_ options: AttachmentPickerOptions) async -> [PendingPick] {
    guard let presenter = presenterViewController() else { return [] }
    let inPlace = options.plainDocuments
    let maxBytes = Int(options.maxVideoBytes)
    return await withCheckedContinuation { continuation in
      let picker = UIDocumentPickerViewController(
        forOpeningContentTypes: [.item], asCopy: !inPlace)
      picker.allowsMultipleSelection = true
      let handler = DocumentPickerDelegate { urls in
        delegate = nil
        continuation.resume(
          returning: urls.map { url in
            PendingPick(name: url.lastPathComponent) { destination in
              if inPlace { return try copyInPlace(url, to: destination, maxBytes: maxBytes) }
              // `asCopy` stages each pick in tmp/<bundle id>-Inbox, which nothing else empties.
              defer { try? FileManager.default.removeItem(at: url) }
              try FileManager.default.moveItem(at: url, to: destination)
            }
          })
      }
      delegate = handler
      picker.delegate = handler
      presenter.present(picker, animated: true)
    }
  }

  /// Copies a document of at most `maxBytes`, which is read into memory whole.
  private static func copyInPlace(_ source: URL, to destination: URL, maxBytes: Int) throws {
    let accessing = source.startAccessingSecurityScopedResource()
    defer { if accessing { source.stopAccessingSecurityScopedResource() } }
    // Checked before the coordinated read, which downloads a cloud file.
    let size = fileSize(source)
    if size > maxBytes { throw OversizedFile(size: size) }
    var coordinationError: NSError?
    var copied = Result<Void, Error>.success(())
    NSFileCoordinator().coordinate(
      readingItemAt: source, options: .withoutChanges, error: &coordinationError
    ) { url in
      copied = Result {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        let data = try handle.read(upToCount: maxBytes + 1) ?? Data()
        if data.count > maxBytes { throw OversizedFile(size: data.count) }
        try data.write(to: destination)
      }
    }
    if let coordinationError { throw coordinationError }
    try copied.get()
  }

  private static func photoPick(_ result: PHPickerResult) -> PendingPick {
    let provider = result.itemProvider
    let isVideo = provider.hasItemConformingToTypeIdentifier(UTType.movie.identifier)
    let typeIdentifier =
      provider.registeredTypeIdentifiers.first { identifier in
        guard let type = UTType(identifier) else { return false }
        return type.conforms(to: isVideo ? .movie : .image)
      } ?? (isVideo ? UTType.movie : UTType.image).identifier
    let ext = UTType(typeIdentifier)?.preferredFilenameExtension
    let base = provider.suggestedName ?? (isVideo ? "video" : "image")
    let name = ext.map { base.hasSuffix(".\($0)") ? base : "\(base).\($0)" } ?? base
    nonisolated(unsafe) let unsafeProvider = provider
    return PendingPick(name: name) { destination in
      try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
        // Downloads iCloud originals; the file only exists until the handler returns.
        _ = unsafeProvider.loadFileRepresentation(forTypeIdentifier: typeIdentifier) { url, error in
          guard let url else {
            continuation.resume(throwing: error ?? RuntimeError("The photo could not be read."))
            return
          }
          do {
            try FileManager.default.copyItem(at: url, to: destination)
            continuation.resume()
          } catch {
            continuation.resume(throwing: error)
          }
        }
      }
    }
  }

  /// Copies each pick under Caches/t3code/composer-attachments, fitting images to the options.
  static func copy(
    _ picks: [PendingPick], options: AttachmentPickerOptions, fromDocuments: Bool
  ) async -> AttachmentPickResult {
    guard !picks.isEmpty, let directory = try? attachmentDirectory() else {
      return AttachmentPickResult(attachments: [], failedNames: picks.map(\.name))
    }
    var attachments: [PickedAttachment] = []
    var failedNames: [String] = []
    for pick in picks {
      let id = UUID().uuidString.lowercased()
      let safeName = safeFileName(pick.name)
      let destination = directory.appendingPathComponent("\(id)-\(safeName)")
      do {
        try await pick.copy(destination)
        attachments.append(
          try describe(
            destination, name: pick.name, id: id, directory: directory, options: options,
            fromDocuments: fromDocuments || pick.isDocument))
      } catch let oversized as OversizedFile {
        attachments.append(
          PickedAttachment(
            path: relativePath(destination), name: pick.name, mimeType: "application/octet-stream",
            sizeBytes: Double(oversized.size), kind: "file", width: 0, height: 0,
            thumbnailPath: ""))
      } catch {
        try? FileManager.default.removeItem(at: destination)
        failedNames.append(pick.name)
      }
    }
    return AttachmentPickResult(attachments: attachments, failedNames: failedNames)
  }

  private static func describe(
    _ file: URL, name: String, id: String, directory: URL, options: AttachmentPickerOptions,
    fromDocuments: Bool
  ) throws -> PickedAttachment {
    let type = UTType(filenameExtension: file.pathExtension)
    let mimeType = type?.preferredMIMEType ?? "application/octet-stream"
    let size = fileSize(file)
    guard size > 0 else { throw RuntimeError("\(name) is empty.") }
    let thumbnail = directory.appendingPathComponent("\(id)-thumbnail.jpg")
    if !options.plainDocuments, type?.conforms(to: .movie) == true {
      let dimensions = videoSize(file)
      let thumbnailPath = writeVideoThumbnail(file, to: thumbnail) ? relativePath(thumbnail) : ""
      return PickedAttachment(
        path: relativePath(file), name: name, mimeType: mimeType, sizeBytes: Double(size),
        kind: "video", width: dimensions.width,
        height: dimensions.height, thumbnailPath: thumbnailPath)
    }
    let isImage = !options.plainDocuments && type?.conforms(to: .image) == true
    let keepsFormat = options.imageMimeTypes.contains(mimeType)
    // The document picker keeps an unsupported or oversized picture a plain file, like apps/mobile.
    if !isImage || (fromDocuments && (!keepsFormat || Double(size) > options.maxImageBytes)) {
      return PickedAttachment(
        path: relativePath(file), name: name, mimeType: mimeType, sizeBytes: Double(size),
        kind: "file", width: 0, height: 0, thumbnailPath: "")
    }
    let fitted = try fitImage(
      file, name: name, mimeType: mimeType, keepsFormat: keepsFormat, options: options)
    let thumbnailPath = writeImageThumbnail(fitted.url, to: thumbnail) ? relativePath(thumbnail) : ""
    return PickedAttachment(
      path: relativePath(fitted.url), name: fitted.name, mimeType: fitted.mimeType,
      sizeBytes: Double(fileSize(fitted.url)), kind: "image", width: fitted.width,
      height: fitted.height, thumbnailPath: thumbnailPath)
  }

  private struct FittedImage {
    let url: URL
    let name: String
    let mimeType: String
    let width: Double
    let height: Double
  }

  /// apps/mobile's composer image fit: a supported original under the byte cap keeps its bytes
  /// unless a PNG or JPEG edge is over the limit; anything else renders as JPEG until it fits.
  private static func fitImage(
    _ file: URL, name: String, mimeType: String, keepsFormat: Bool,
    options: AttachmentPickerOptions
  ) throws -> FittedImage {
    guard let source = CGImageSourceCreateWithURL(file as CFURL, nil) else {
      throw RuntimeError("Failed to read \(name).")
    }
    let size = orientedSize(source)
    // An image source opens lazily, so a file that only claims to be an image gets this far.
    guard size.width > 0, size.height > 0 else {
      throw RuntimeError("Failed to read \(name).")
    }
    let longest = max(size.width, size.height)
    let maxEdge = options.maxImageEdge
    let fitsBytes = keepsFormat && Double(fileSize(file)) <= options.maxImageBytes
    let downscalable = mimeType == "image/png" || mimeType == "image/jpeg"
    if fitsBytes && (!downscalable || longest <= maxEdge) {
      return FittedImage(
        url: file, name: name, mimeType: mimeType, width: size.width, height: size.height)
    }
    // An oversized edge rescales in its own format; anything else becomes a JPEG.
    let sameFormat = fitsBytes && downscalable
    let png = sameFormat && mimeType == "image/png"
    let outputMime = sameFormat ? mimeType : "image/jpeg"
    let outputName =
      sameFormat
        || name.range(of: #"\.jpe?g$"#, options: [.regularExpression, .caseInsensitive]) != nil
      ? name : "\((name as NSString).deletingPathExtension).jpg"
    let output = file.deletingLastPathComponent()
      .appendingPathComponent("\(UUID().uuidString.lowercased())-\(safeFileName(outputName))")
    var edge = longest > 0 ? min(longest, maxEdge) : maxEdge
    // Encoded size tracks pixel count, so each retry scales the edge by the square root.
    for attempt in 0...3 {
      guard let image = render(source, maxEdge: edge),
        let data = encode(image, png: png)
      else { throw RuntimeError("Failed to read \(name).") }
      let bytes = Double(data.count)
      if bytes <= options.maxImageBytes || attempt == 3 {
        guard bytes <= options.maxImageBytes else {
          throw RuntimeError("\(name) exceeds the attachment limit.")
        }
        try data.write(to: output, options: .atomic)
        try? FileManager.default.removeItem(at: file)
        return FittedImage(
          url: output, name: outputName, mimeType: outputMime, width: Double(image.width),
          height: Double(image.height))
      }
      edge = max(1, floor(edge * sqrt(options.maxImageBytes / bytes) * 0.9))
    }
    throw RuntimeError("\(name) exceeds the attachment limit.")
  }

  private static func render(_ source: CGImageSource, maxEdge: Double) -> CGImage? {
    CGImageSourceCreateThumbnailAtIndex(
      source, 0,
      [
        kCGImageSourceCreateThumbnailFromImageAlways: true,
        kCGImageSourceCreateThumbnailWithTransform: true,
        kCGImageSourceThumbnailMaxPixelSize: maxEdge,
      ] as CFDictionary)
  }

  private static func encode(_ image: CGImage, png: Bool) -> Data? {
    let data = NSMutableData()
    let type = (png ? UTType.png : UTType.jpeg).identifier as CFString
    guard let destination = CGImageDestinationCreateWithData(data, type, 1, nil) else { return nil }
    // ImageIO can return a 16-bit thumbnail for a screenshot, doubling the upload.
    let properties: [CFString: Any] =
      png ? [kCGImagePropertyDepth: 8] : [kCGImageDestinationLossyCompressionQuality: jpegQuality]
    CGImageDestinationAddImage(destination, image, properties as CFDictionary)
    return CGImageDestinationFinalize(destination) ? data as Data : nil
  }

  private static func orientedSize(_ source: CGImageSource) -> (width: Double, height: Double) {
    guard
      let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
      let width = properties[kCGImagePropertyPixelWidth] as? Double,
      let height = properties[kCGImagePropertyPixelHeight] as? Double
    else { return (0, 0) }
    let orientation = properties[kCGImagePropertyOrientation] as? UInt32 ?? 1
    return orientation >= 5 ? (height, width) : (width, height)
  }

  private static func writeImageThumbnail(_ file: URL, to destination: URL) -> Bool {
    guard let source = CGImageSourceCreateWithURL(file as CFURL, nil),
      let image = render(source, maxEdge: thumbnailEdge),
      let data = encode(image, png: false)
    else { return false }
    return (try? data.write(to: destination, options: .atomic)) != nil
  }

  private static func writeVideoThumbnail(_ file: URL, to destination: URL) -> Bool {
    let generator = AVAssetImageGenerator(asset: AVURLAsset(url: file))
    generator.appliesPreferredTrackTransform = true
    generator.maximumSize = CGSize(width: thumbnailEdge, height: thumbnailEdge)
    guard let image = try? generator.copyCGImage(at: .zero, actualTime: nil),
      let data = encode(image, png: false)
    else { return false }
    return (try? data.write(to: destination, options: .atomic)) != nil
  }

  private static func videoSize(_ file: URL) -> (width: Double, height: Double) {
    guard let track = AVURLAsset(url: file).tracks(withMediaType: .video).first else { return (0, 0) }
    let size = track.naturalSize.applying(track.preferredTransform)
    return (Double(abs(size.width)), Double(abs(size.height)))
  }

  private static func fileSize(_ file: URL) -> Int {
    (try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
  }

  /// Caches/t3code, the root T3Platform's cache file APIs resolve paths against.
  private static func cacheRoot() throws -> URL {
    try FileManager.default
      .url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
      .appendingPathComponent("t3code", isDirectory: true)
  }

  private static func attachmentDirectory() throws -> URL {
    let directory = try cacheRoot().appendingPathComponent("composer-attachments", isDirectory: true)
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    return directory
  }

  private static func relativePath(_ file: URL) -> String {
    "composer-attachments/\(file.lastPathComponent)"
  }

  /// ASCII and within the 255-byte name limit after the id prefix, keeping the extension's tail.
  private static func safeFileName(_ name: String) -> String {
    let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "._-"))
    let ascii = String(
      name.unicodeScalars.map { $0.isASCII && allowed.contains($0) ? Character($0) : "_" })
    let trimmed = ascii.trimmingCharacters(in: CharacterSet(charactersIn: "."))
    return String((trimmed.isEmpty ? "file" : trimmed).suffix(180))
  }
}

@MainActor
private func presenterViewController() -> UIViewController? {
  let window = UIApplication.shared.connectedScenes
    .compactMap { ($0 as? UIWindowScene)?.keyWindow }
    .first
  var top = window?.rootViewController
  while let presented = top?.presentedViewController { top = presented }
  return top
}

/// The pickers report a swipe-down dismissal as an empty pick or a cancel.
private final class PhotoPickerDelegate: NSObject, PHPickerViewControllerDelegate {
  private var onFinish: (([PHPickerResult]) -> Void)?

  init(onFinish: @escaping ([PHPickerResult]) -> Void) { self.onFinish = onFinish }

  func picker(_ picker: PHPickerViewController, didFinishPicking results: [PHPickerResult]) {
    picker.dismiss(animated: true)
    finish(results)
  }

  private func finish(_ results: [PHPickerResult]) {
    onFinish?(results)
    onFinish = nil
  }
}

private final class DocumentPickerDelegate: NSObject, UIDocumentPickerDelegate {
  private var onFinish: (([URL]) -> Void)?

  init(onFinish: @escaping ([URL]) -> Void) { self.onFinish = onFinish }

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    finish(urls)
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    finish([])
  }

  private func finish(_ urls: [URL]) {
    onFinish?(urls)
    onFinish = nil
  }
}
